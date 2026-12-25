import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { LocalEngine } from "../../src/engine.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import { type ConfigNode, newNode } from "../../src/server/config/node.ts";
import { MemoryFiles } from "../../src/storage/files.ts";

async function run(engine: LocalEngine, sql: string): Promise<unknown[][]> {
	const { rows } = await executeQuery(sql, new QueryContext(new Session(engine)));
	const result: unknown[][] = [];
	for await (const { columns, rows: count } of rows ?? []) {
		for (let i = 0; i < count; i++) result.push(columns.map((column) => column.get(i)));
	}
	return result;
}

const text = (files: MemoryFiles, path: string): string => new TextDecoder().decode(files.read(path));

async function open(options: ConstructorParameters<typeof LocalEngine>[0]): Promise<LocalEngine> {
	const engine = new LocalEngine(options);
	await engine.start();
	return engine;
}

/** A policy with one disk in each volume. */
const policyOf = (name: string, disks: Record<string, string>, more = ""): string => {
	const volumes = Object.entries(disks).map(([volume, disk]) => `  ${volume}:\n    disk: ${disk}\n`);
	return `CREATE STORAGE POLICY ${name} AS $$volumes:\n${volumes.join("")}${more}$$`;
};

const partsOf = (engine: LocalEngine, table: string): Promise<unknown[][]> =>
	run(engine, `SELECT name, disk_name, to_int32(rows) FROM system.parts WHERE active AND table = '${table}' ORDER BY name`);

/** A disk that is soon full. */
class SmallFiles extends MemoryFiles {
	readonly #size: number;

	constructor(megabytes: number) {
		super();
		this.#size = megabytes * 2 ** 20;
	}

	#used(path = ""): number {
		return this.list(path).reduce((sum, name) => {
			const inner = path ? `${path}/${name}` : name;
			return sum + (this.isFolder(inner) ? this.#used(inner) : this.size(inner));
		}, 0);
	}

	override capacity(): number {
		return this.#size;
	}

	override free(): number {
		return this.#size - this.#used();
	}
}

describe("disks and storage policies", () => {
	test("parts move between disks, and everything is there again after a restart", async () => {
		const files = new MemoryFiles();
		let engine = await open({ files });
		await run(engine, "CREATE DISK fast disk(type = local, path = '/fast/')");
		await run(engine, "CREATE DISK slow disk(type = local, path = '/slow/', keep_free_space_bytes = 10)");
		await run(engine, "CREATE DISK safe disk(type = encrypted, disk = 'fast', path = 'safe/', key = '1234567812345678')");
		await run(engine, policyOf("tiers", { hot: "fast", cold: "slow" }));
		await run(engine, policyOf("secret", { main: "safe" }));
		await run(engine, "CREATE STREAM t (a int32) ENGINE = MergeTree ORDER BY a SETTINGS storage_policy = 'tiers'");
		await run(engine, "CREATE STREAM s (a string) ENGINE = MergeTree ORDER BY a SETTINGS storage_policy = 'secret'");
		await run(engine, "INSERT INTO t (a) SELECT number FROM numbers(100)");
		await run(engine, "INSERT INTO t (a) SELECT number FROM numbers(10)");
		await run(engine, "INSERT INTO s (a) VALUES ('a needle in a haystack')");
		await run(engine, "ALTER STREAM t MOVE PART 'all_1_1_0' TO VOLUME 'cold'");
		const moved = [
			["all_1_1_0", "slow", 100],
			["all_2_2_0", "fast", 10],
		];
		assert.deepEqual(await partsOf(engine, "t"), moved);
		await assert.rejects(run(engine, "ALTER STREAM t MOVE PART 'all_1_1_0' TO DISK 'slow'"), {
			codeName: "UNKNOWN_DISK",
			message: "Part 'all_1_1_0' is already on disk 'slow'",
		});
		await assert.rejects(run(engine, "DROP DISK slow"), { codeName: "CANNOT_DELETE_DISK" });
		await assert.rejects(run(engine, "DROP STORAGE POLICY tiers"), /it used by: default.t/);
		await engine.stop();

		engine = await open({ files });
		assert.deepEqual(await partsOf(engine, "t"), moved);
		assert.deepEqual(await run(engine, "SELECT sum(a) FROM t"), [[4995n]]);
		assert.deepEqual(await run(engine, "SELECT a FROM s"), [["a needle in a haystack"]]);
		assert.deepEqual(await run(engine, "SELECT name, type, is_encrypted, used_by FROM system.disks"), [
			["default", "Memory", 0, "default"],
			["fast", "Local", 0, "tiers"],
			["safe", "Local", 1, "secret"],
			["slow", "Local", 0, "tiers"],
		]);
		const [[path]] = (await run(engine, "SELECT path FROM system.parts WHERE active AND table = 's'")) as [[string]];
		const stored = `storage/local/fast/safe/${path.slice(path.indexOf("store/"))}`;
		assert.deepEqual([...files.read(`${stored}columns.txt`).subarray(0, 3)], [...new TextEncoder().encode("ENC")]);
		await run(engine, "DROP STREAM t");
		await run(engine, "DROP STORAGE POLICY tiers");
		await run(engine, "DROP DISK slow");
		assert.deepEqual(files.list("storage/disks"), ["fast.sql", "safe.sql"]);
		assert.equal(text(files, "storage/disks/fast.sql"), "CREATE DISK fast disk(type = local, path = '/fast/')\n");
		await engine.stop();
	});

	test("TTL chooses the disk of new parts, and moves those that get old", async () => {
		const engine = await open({});
		await run(engine, "CREATE DISK slow disk(type = local, path = '/slow/')");
		await run(engine, policyOf("tiers", { hot: "default", cold: "slow" }));
		const make = "ENGINE = MergeTree ORDER BY a";
		await run(engine, `CREATE STREAM t (a int32, d datetime) ${make} TTL d TO VOLUME 'cold' SETTINGS storage_policy = 'tiers'`);
		await run(engine, "INSERT INTO t (a, d) SELECT 1, now() - 10");
		await run(engine, "INSERT INTO t (a, d) SELECT 2, now() + 1000");
		assert.deepEqual(await partsOf(engine, "t"), [
			["all_1_1_0", "slow", 1],
			["all_2_2_0", "default", 1],
		]);
		await run(engine, "INSERT INTO t (a, d) SELECT 3, now() + 1");
		for (let i = 0; i < 40 && (await partsOf(engine, "t"))[2]![1] === "default"; i++) await new Promise((wake) => setTimeout(wake, 100));
		assert.deepEqual((await partsOf(engine, "t"))[2], ["all_3_3_0", "slow", 1]);
		await assert.rejects(run(engine, `CREATE STREAM u (a int32, d datetime) ${make} TTL d TO DISK 'slow'`), {
			codeName: "BAD_TTL_EXPRESSION",
			message: "No such disk `slow` for given storage policy",
		});
		await engine.stop();
	});

	test("the largest parts leave a disk that gets full", async () => {
		const section = (name: string, children: readonly ConfigNode[]): ConfigNode => newNode(name, [...children]);
		const disk = (name: string): ConfigNode => section(name, [newNode("type", [], "local"), newNode("path", [], `/${name}/`)]);
		const volume = (name: string, on: string): ConfigNode => section(name, [newNode("disk", [], on)]);
		const volumes = section("volumes", [volume("hot", "small"), volume("cold", "large")]);
		const configuration = section("storage_configuration", [
			section("disks", [disk("small"), disk("large")]),
			section("policies", [section("tiers", [volumes, newNode("move_factor", [], "0.5")])]),
		]);
		const sizes: Record<string, number> = { "/small/": 5, "/large/": 100 };
		const engine = await open({ disks: { configuration, open: (path) => new SmallFiles(sizes[path]!) } });
		await run(engine, "CREATE STREAM t (a string) ENGINE = MergeTree ORDER BY a SETTINGS storage_policy = 'tiers'");
		await run(engine, "INSERT INTO t (a) SELECT hex(rand64()) || hex(rand64(1)) FROM numbers(20000)");
		await run(engine, "INSERT INTO t (a) SELECT hex(rand64()) || hex(rand64(1)) FROM numbers(65000)");
		await run(engine, "INSERT INTO t (a) SELECT hex(rand64()) || hex(rand64(1)) FROM numbers(65000)");
		await run(engine, "SYSTEM STOP MERGES t");
		for (let i = 0; i < 40 && (await partsOf(engine, "t")).every(([, name]) => name === "small"); i++) {
			await new Promise((wake) => setTimeout(wake, 100));
		}
		assert.ok((await partsOf(engine, "t")).some(([, name]) => name === "large"));
		assert.deepEqual(await run(engine, "SELECT count() FROM t"), [[150000n]]);
		await engine.stop();
	});

	test("a table has a disk of its own", async () => {
		const files = new MemoryFiles();
		const engine = await open({ files });
		await run(engine, "CREATE STREAM t (a int32) ENGINE = MergeTree ORDER BY a SETTINGS disk = disk(type = local, path = '/own/')");
		await run(engine, "INSERT INTO t (a) VALUES (1)");
		await engine.stop();
		const again = await open({ files });
		assert.deepEqual(await run(again, "SELECT a FROM t"), [[1]]);
		const [[policy]] = (await run(again, "SELECT storage_policy FROM system.tables WHERE name = 't'")) as [[string]];
		assert.match(policy, /^____tmp_internal_\d+$/);
		assert.ok(files.exists("storage/local/own/store"));
		await again.stop();
	});

	test("what is wrong with a policy", async () => {
		const engine = await open({});
		const refused: [policy: string, codeName: string, message: string | RegExp][] = [
			["volumes:\n  a:\n    disk: nope", "INVALID_CONFIG_PARAMETER", "Disk 'nope' in volume 'a' does not exists."],
			["volumes:\n  a:\n    x: 1", "NO_ELEMENTS_IN_CONFIG", "Volume a must contain at least one disk."],
			["x: 1", "NO_ELEMENTS_IN_CONFIG", "Invalid storage policy yaml configuration, missing 'volumes' node"],
			["volumes:\n  a:\n    disk: [default, default]", "CANNOT_CREATE_STORAGE_POLICY", /error_code=138 .* \(`default` is duplicated\)/],
			[
				"volumes:\n  a:\n    disk: default\nmove_factor: 2",
				"CANNOT_CREATE_STORAGE_POLICY",
				/have to be in \[0., 1.\] interval, but set to 2/,
			],
		];
		for (const [policy, codeName, message] of refused) {
			await assert.rejects(run(engine, `CREATE STORAGE POLICY p AS $$${policy}$$`), { codeName, message });
		}
		await assert.rejects(run(engine, "CREATE STREAM t (a int32) ENGINE = MergeTree ORDER BY a SETTINGS storage_policy = 'p'"), {
			codeName: "UNKNOWN_POLICY",
		});
		await engine.stop();
	});
});
