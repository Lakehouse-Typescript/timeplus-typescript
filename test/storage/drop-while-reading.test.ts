import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import type { PlanRun } from "../../src/processors/run.ts";
import { DiskFiles } from "../../src/storage/disk-files.ts";
import { type Files, MemoryFiles } from "../../src/storage/files.ts";
import { StreamTable } from "../../src/storage/stream/table.ts";
import type { TableId } from "../../src/storage/table.ts";
import { StreamClient } from "../stream/client.ts";
import { copyOf } from "../stream/copied-files.ts";

const folder = mkdtempSync(join(tmpdir(), "timeplus-drop-"));
after(() => rmSync(folder, { recursive: true, force: true }));

let folders = 0;
const places: readonly (readonly [string, () => Files])[] = [
	["in memory", () => new MemoryFiles()],
	["on the disk", () => DiskFiles.alone(join(folder, String(++folders)))],
];

const settings = "min_bytes_for_wide_part = 0, min_rows_for_wide_part = 0, max_bytes_to_merge_at_max_space_in_pool = 1";
const columns = "(a int64, p uint8) PARTITION BY p ORDER BY a";
const kinds = {
	table: {
		create: (name: string) => `CREATE STREAM ${name} ${columns.replace(") ", ") ENGINE = MergeTree ")} SETTINGS ${settings}`,
		from: "d.t",
	},
	stream: { create: (name: string) => `CREATE STREAM ${name} ${columns} SETTINGS ${settings}`, from: "table(d.t)" },
} as const;
type Kind = keyof typeof kinds;
const both: readonly Kind[] = ["table", "stream"];

/** Rows of the table: 0 to 2999, a thousand in each partition. */
const all = (2999 * 3000) / 2;

async function fill(client: StreamClient, id: TableId, factor = 1): Promise<void> {
	const { database, name } = id;
	for (let p = 0; p < 3; p++) {
		assert.equal(
			await client.run(`INSERT INTO ${database}.${name} (a, p) SELECT ${factor} * (${p} * 1000 + number), ${p} FROM numbers(1000)`),
			"",
		);
		const table = client.engine.catalog.get(id);
		if (table instanceof StreamTable) await table.flush();
	}
}

async function start(files: Files, kind: Kind, engine = "Atomic"): Promise<StreamClient> {
	const client = await StreamClient.start(files);
	const create = engine === "Ordinary" ? "ATTACH" : "CREATE";
	assert.equal(await client.run(`${create} DATABASE d ENGINE = ${engine}`, kinds[kind].create("d.t")), "");
	await fill(client, { database: "d", name: "t" });
	return client;
}

/** A query that adds up the numbers that it reads. */
class Scan {
	readonly #rows: PlanRun;
	#sum = 0;

	private constructor(rows: PlanRun) {
		this.#rows = rows;
	}

	static async open({ engine }: StreamClient, kind: Kind): Promise<Scan> {
		const sql = `SELECT a FROM ${kinds[kind].from} SETTINGS max_block_size = 100`;
		const { rows } = await executeQuery(sql, new QueryContext(new Session(engine)));
		return new Scan(rows as PlanRun);
	}

	async read(chunks = Number.POSITIVE_INFINITY): Promise<number> {
		for (let i = 0; i < chunks; i++) {
			const chunk = await this.#rows.next();
			if (!chunk) break;
			for (let row = 0; row < chunk.rows; row++) this.#sum += Number(chunk.columns[0]!.get(row));
		}
		return this.#sum;
	}
}

/** Folders with data and logs of tables, but not those of databases and of the system. */
function dataFolders({ files, engine }: StreamClient): string[] {
	const known = new Set<string | undefined>([...engine.catalog.databases()].map((database) => database.uuid));
	for (const { id } of engine.catalog.loaded()) if (id.database === "system") known.add(id.uuid);
	const logs = files.list("nativelog").flatMap((folder) => files.list(`nativelog/${folder}`));
	return [...files.list("store"), ...logs].filter((name) => !known.has(name.slice(0, 36)));
}

const wait = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

interface Case {
	readonly sql: readonly string[];
	readonly kinds?: readonly Kind[];
	/** The rows of the table after it; none if it is gone. */
	readonly left?: string;
	/** The table is there again after a restart. */
	readonly comesBack?: boolean;
}

const count = "SELECT count(), sum(a) FROM";
const cases: readonly Case[] = [
	{ sql: ["DROP STREAM d.t"] },
	{ sql: ["DROP DATABASE d CASCADE"] },
	{ sql: ["TRUNCATE STREAM d.t"], left: "0\t0" },
	{ sql: ["ALTER STREAM d.t DROP PARTITION 1"], left: "2000\t2999000" },
	{ sql: ["ALTER STREAM d.t DETACH PARTITION 1"], kinds: ["table"], left: "2000\t2999000" },
	{
		sql: [kinds.table.create("d.o"), "INSERT INTO d.o VALUES (7, 1)", "ALTER STREAM d.t REPLACE PARTITION 1 FROM d.o"],
		kinds: ["table"],
		left: "2001\t2999007",
	},
	{
		sql: [kinds.table.create("d.o"), "ALTER STREAM d.t MOVE PARTITION 1 TO TABLE d.o", "DROP STREAM d.o"],
		kinds: ["table"],
		left: "2000\t2999000",
	},
	{ sql: ["DETACH STREAM d.t"], kinds: ["table"], comesBack: true },
	{
		sql: ["OPTIMIZE STREAM d.t FINAL", "ALTER STREAM d.t DELETE WHERE a < 1000 SETTINGS mutations_sync = 1"],
		kinds: ["table"],
		left: "2000\t3999000",
	},
];

for (const [place, newFiles] of places) {
	describe(`Rows go away while a query reads them, ${place}`, () => {
		for (const { sql, kinds: only = both, left, comesBack = false } of cases) {
			for (const kind of only) {
				test(`${sql.at(-1)} of a ${kind}`, async () => {
					const client = await start(newFiles(), kind);
					const [planned, begun] = [await Scan.open(client, kind), await Scan.open(client, kind)];
					await begun.read(3);
					// The set is made before the first part is looked at.
					const { from } = kinds[kind];
					const late = client.run(`${count} ${from} WHERE a IN (SELECT number + 0 * sleep(0.2) FROM numbers(3000))`);
					await wait(20);
					for (const statement of sql) assert.equal(await client.run(statement), "");
					const killed = client.files instanceof MemoryFiles ? copyOf(client.files) : undefined;
					assert.equal(await late, `3000\t${all}`);
					assert.equal(await begun.read(), all);
					assert.equal(await planned.read(), all);
					await wait(0);
					const now = await client.run(`${count} ${from}`);
					if (left === undefined) assert.match(now, /^Code: (60|81)\./);
					else assert.equal(now, left);
					if (left === undefined && !comesBack) assert.deepEqual(dataFolders(client), []);
					assert.deepEqual(client.files.list("metadata_dropped"), []);
					await client.restart();
					const later = await client.run(`${count} ${from}`);
					const wanted = comesBack ? `3000\t${all}` : now.split(" ")[0];
					assert.equal(later.split(" ")[0], wanted);
					await client.engine.stop();
					if (!killed) return;
					const next = await StreamClient.start(killed);
					assert.equal((await next.run(`${count} ${from}`)).split(" ")[0], wanted, "after a crash");
					await next.engine.stop();
				});
			}
		}

		for (const kind of both) {
			test(`a new ${kind} takes the name at once`, async () => {
				const client = await start(newFiles(), kind);
				const scan = await Scan.open(client, kind);
				await scan.read(3);
				assert.equal(await client.run("DROP STREAM d.t", kinds[kind].create("d.t")), "");
				assert.equal(client.files.list("metadata_dropped").length, 1);
				await fill(client, { database: "d", name: "t" }, 2);
				assert.equal(await client.run(`${count} ${kinds[kind].from}`), `3000\t${2 * all}`);
				assert.equal(await scan.read(), all);
				await client.restart();
				assert.equal(await client.run(`${count} ${kinds[kind].from}`), `3000\t${2 * all}`);
				await client.engine.stop();
			});

			test(`a restart removes a ${kind} that was still read`, async () => {
				const client = await start(newFiles(), kind);
				const scan = await Scan.open(client, kind);
				await scan.read(3);
				assert.equal(await client.run("DROP STREAM d.t", kinds[kind].create("d.o")), "");
				await fill(client, { database: "d", name: "o" });
				assert.equal(dataFolders(client).length, kind === "stream" ? 4 : 2);
				await client.restart();
				assert.equal(dataFolders(client).length, kind === "stream" ? 2 : 1);
				assert.deepEqual(client.files.list("metadata_dropped"), []);
				assert.equal(await client.run(`${count} ${kinds[kind].from.replace("d.t", "d.o")}`), `3000\t${all}`);
				await client.engine.stop();
			});

			test(`SYNC waits for the readers of a ${kind}`, async () => {
				const client = await start(newFiles(), kind);
				const scan = await Scan.open(client, kind);
				let isDone = false;
				const drop = client.run("DROP STREAM d.t SYNC").then((result) => {
					isDone = true;
					return result;
				});
				await wait(20);
				assert.equal(isDone, false);
				assert.equal(await scan.read(), all);
				assert.equal(await drop, "");
				assert.deepEqual(dataFolders(client), []);
				await client.engine.stop();
			});
		}

		test("a table without a uuid is dropped when nobody reads it", async () => {
			const client = await start(newFiles(), "table", "Ordinary");
			const scan = await Scan.open(client, "table");
			await scan.read(3);
			const locked = await client.run("DROP STREAM d.t SETTINGS lock_acquire_timeout = 1");
			assert.match(locked, /^Code: 473\. DB::Exception: WRITE locking attempt on "d\.t" has timed out! \(1000ms\)/);
			const drop = client.run("DROP STREAM d.t");
			assert.equal(await scan.read(), all);
			assert.equal(await drop, "");
			assert.deepEqual(client.files.list("data/d"), []);
			await client.engine.stop();
		});

		test("files that are found by the name of a table move when it gets another one", async () => {
			const client = await start(newFiles(), "table", "Ordinary");
			const scan = await Scan.open(client, "table");
			const rename = client.run("RENAME STREAM d.t TO d.o");
			assert.equal(await scan.read(), all);
			assert.equal(await rename, "");
			assert.equal(await client.run("INSERT INTO d.o VALUES (1, 7)", `${count} d.o`), `3001\t${all + 1}`);
			assert.deepEqual(client.files.list("data/d"), ["o"]);
			await client.restart();
			assert.equal(await client.run(`${count} d.o`), `3001\t${all + 1}`);
			await client.engine.stop();
		});

		test("a function that looks into a table keeps it", async () => {
			const client = await start(newFiles(), "table");
			const join = "CREATE STREAM d.j (a int64, b string) ENGINE = Join(ANY, LEFT, a)";
			assert.equal(await client.run(join, "INSERT INTO d.j VALUES (1, 'one')"), "");
			const scan = client.run("SELECT max(join_get('d.j', 'b', a) || to_string(sleep_each_row(0.01))) FROM d.t WHERE a < 20");
			const { users } = client.engine.catalog.get({ database: "d", name: "j" });
			while (users.isFree()) await new Promise((wake) => setTimeout(wake, 1));
			assert.equal(await client.run("DROP STREAM d.j"), "");
			assert.equal(await scan, "one0");
			await client.engine.stop();
		});

		test("a statement does not wait for itself", async () => {
			const client = await start(newFiles(), "stream");
			const view = "CREATE VIEW d.v AS SELECT a FROM d.t WHERE a IN (SELECT a FROM table(d.t))";
			assert.equal(await client.run(view, "DETACH DATABASE d", "ATTACH DATABASE d", "DROP VIEW d.v SYNC", "DROP STREAM d.t SYNC"), "");
			assert.deepEqual(dataFolders(client), []);
			await client.engine.stop();
		});

		test("a detached table does not come back while somebody reads it", async () => {
			const client = await start(newFiles(), "table");
			let scan = await Scan.open(client, "table");
			await scan.read(3);
			assert.equal(await client.run("DETACH STREAM d.t"), "");
			const inUse = /^Code: 57\. DB::Exception: Cannot attach stream with UUID .*, because it was detached but still used by some query/;
			const sync = "SET database_atomic_wait_for_drop_and_detach_synchronously";
			assert.match(await client.run(`${sync} = 1`, "ATTACH STREAM d.t"), inUse);
			assert.match(
				await client.run("DETACH DATABASE d"),
				/^Code: 219\. .*Database d cannot be detached, because some tables are still in use/,
			);
			assert.equal(await scan.read(), all);
			assert.equal(await client.run("ATTACH STREAM d.t", `${sync} = 0`, `${count} d.t`), `3000\t${all}`);
			scan = await Scan.open(client, "table");
			await scan.read(3);
			assert.equal(await client.run("DETACH STREAM d.t"), "");
			const waiting = client.run("ATTACH STREAM d.t", `${count} d.t`);
			assert.equal(await scan.read(), all);
			assert.equal(await waiting, `3000\t${all}`);
			await client.engine.stop();
		});
	});
}
