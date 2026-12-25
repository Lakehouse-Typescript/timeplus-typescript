import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { bytesToString, stringToBytes } from "../../src/common/bstr.ts";
import type { Host } from "../../src/connectors/host.ts";
import { LocalEngine } from "../../src/engine.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import { MemoryFiles } from "../../src/storage/files.ts";

/** The bucket `data` of a server of S3, in place of `fetch`. */
class Bucket {
	readonly objects = new Map<string, Uint8Array>();
	/** Headers with attributes of the objects. */
	readonly attributes = new Map<string, readonly (readonly [string, string])[]>();
	readonly read: string[] = [];
	/** The keys that requests came with. */
	readonly users = new Set<string | undefined>();
	isFull = false;

	get size(): number {
		return this.objects.size;
	}

	readonly fetch: typeof fetch = async (address, { method = "GET", headers, body } = {}) => {
		const { pathname, searchParams: query } = new URL(String(address));
		const key = decodeURIComponent(pathname).slice("/data/".length);
		const given = new Headers(headers);
		this.users.add(/Credential=(\w+)/.exec(given.get("authorization") ?? "")?.[1]);
		const failed = (status: number, code: string): Response =>
			new Response(`<Error><Code>${code}</Code><Message>${code}</Message></Error>`, { status });
		if (method === "POST") {
			for (const [, name] of bytesToString(body as Uint8Array).matchAll(/<Key>(.*?)<\/Key>/g)) this.objects.delete(name!);
			return new Response("<DeleteResult/>");
		}
		if (method === "PUT") {
			if (this.isFull) return failed(403, "QuotaExceeded");
			const from = given.get("x-amz-copy-source")?.slice("/data/".length);
			this.objects.set(key, from ? this.objects.get(from)! : new Uint8Array(body as Uint8Array));
			const keepsOld = from !== undefined && given.get("x-amz-metadata-directive") !== "REPLACE";
			this.attributes.set(key, keepsOld ? this.attributes.get(from)! : [...given].filter(([name]) => name.startsWith("x-amz-meta-")));
			return new Response("<CopyObjectResult/>", { headers: { etag: '"1"' } });
		}
		if (query.has("list-type")) {
			const keys = [...this.objects.keys()].filter((name) => name.startsWith(query.get("prefix")!)).sort();
			const entries = keys.map((name) => `<Contents><Key>${name}</Key><Size>${this.objects.get(name)!.length}</Size></Contents>`);
			return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${entries.join("")}</ListBucketResult>`);
		}
		const bytes = this.objects.get(key);
		if (!bytes) return failed(404, "NoSuchKey");
		const [, start = "0", end = ""] = /bytes=(\d+)-(\d*)/.exec(given.get("range") ?? "") ?? [];
		const part = new Uint8Array(bytes.subarray(Number(start), end === "" ? undefined : Number(end) + 1));
		if (method === "GET") this.read.push(key);
		const length = { "content-length": String(part.length), ...Object.fromEntries(this.attributes.get(key) ?? []) };
		return new Response(method === "HEAD" ? null : part, { status: given.has("range") ? 206 : 200, headers: length });
	};
}

async function open(files: MemoryFiles, bucket: Pick<Bucket, "fetch">, host?: Host): Promise<LocalEngine> {
	const engine = new LocalEngine({ files, web: { fetch: bucket.fetch, streamsBodies: false }, ...(host && { host }) });
	await engine.start();
	return engine;
}

async function run(engine: LocalEngine, sql: string): Promise<unknown[][]> {
	const { rows } = await executeQuery(sql, new QueryContext(new Session(engine)));
	const result: unknown[][] = [];
	for await (const { columns, rows: count } of rows ?? []) {
		for (let i = 0; i < count; i++) result.push(columns.map((column) => column.get(i)));
	}
	return result;
}

const s3 = (name: string, type = "s3"): string =>
	`CREATE DISK ${name} disk(type = ${type}, endpoint = 'http://s3.test/data/${name}/', access_key_id = 'k', secret_access_key = 's')`;
const columns = "(a uint32, b string, c low_cardinality(string), INDEX i b TYPE bloom_filter GRANULARITY 1)";
const table = (disk: string): string => `${columns} ENGINE = MergeTree ORDER BY a SETTINGS disk = '${disk}', index_granularity = 100`;
const rows = (count: number): string => `SELECT number, 'b' || to_string(number), 'c' || to_string(number % 3) FROM numbers(${count})`;

describe("disks of objects", () => {
	test("a table in S3 with merges, mutations and a restart", async () => {
		const [files, bucket] = [new MemoryFiles(), new Bucket()];
		let engine = await open(files, bucket);
		await run(engine, s3("far"));
		assert.equal(bucket.size, 0);
		await run(engine, `CREATE STREAM t ${table("far")}`);
		await run(engine, `INSERT INTO t (a, b, c) ${rows(1000)}`);
		await run(engine, `INSERT INTO t (a, b, c) ${rows(10)}`);
		const sums = "SELECT count(), sum(a), max(c) FROM t";
		assert.deepEqual(await run(engine, sums), [[1010n, 499545n, "c2"]]);
		await run(engine, "OPTIMIZE STREAM t FINAL");
		await run(engine, "ALTER STREAM t UPDATE c = 'x' WHERE a = 7 SETTINGS mutations_sync = 2");
		await run(engine, "ALTER STREAM t DELETE WHERE a >= 500 SETTINGS mutations_sync = 2");
		assert.deepEqual(await run(engine, sums), [[510n, 124795n, "x"]]);
		assert.deepEqual(await run(engine, "CHECK TABLE t"), [[1]]);
		await engine.stop();

		engine = await open(files, bucket);
		assert.deepEqual(await run(engine, "SELECT a, c FROM t WHERE b = 'b7' ORDER BY a"), [
			[7, "x"],
			[7, "x"],
		]);
		await run(engine, "DROP STREAM t SYNC");
		await engine.stop();
		assert.equal(bucket.size, 0);
	});

	test("the names of files are lost and come back from what the objects say", async () => {
		const [files, bucket] = [new MemoryFiles(), new Bucket()];
		const [sums, order] = ["SELECT count(), sum(a), max(c) FROM t", "SELECT _part, count() FROM t GROUP BY _part ORDER BY _part"];
		let engine = await open(files, bucket);
		await run(engine, s3("far").replace(")", ", send_metadata = 1)"));
		await run(engine, `CREATE STREAM t ${table("far")}, max_bytes_to_merge_at_max_space_in_pool = 1`);
		for (const count of [1000, 10, 20]) await run(engine, `INSERT INTO t (a, b, c) ${rows(count)}`);
		await run(engine, "OPTIMIZE STREAM t FINAL");
		await run(engine, "ALTER STREAM t UPDATE c = 'x' WHERE a = 7 SETTINGS mutations_sync = 2");
		await run(engine, `INSERT INTO t (a, b, c) ${rows(5)}`);
		// Empty files hide the rows of a dropped part.
		await run(engine, `INSERT INTO t (a, b, c) ${rows(3)}`);
		await run(engine, "ALTER STREAM t DROP PART 'all_6_6_0'");
		const before = [await run(engine, sums), await run(engine, order)];
		assert.deepEqual(before[0], [[1035n, 499745n, "x"]]);
		await engine.stop();
		assert.match([...bucket.objects.keys()].join(), /far\/r[01]{64}-file-[a-z]{3}\/[a-z]{29},.*far\/operations\/r[01]{64}-[\w.-]+-rename/);

		files.remove("disks/far");
		files.write("disks/far/restore", new Uint8Array());
		engine = await open(files, bucket);
		assert.deepEqual([await run(engine, sums), await run(engine, order)], before);
		assert.equal(files.exists("disks/far/restore"), false);
		await run(engine, `INSERT INTO t (a, b, c) ${rows(5)}`);
		const active = (await run(engine, "SELECT name FROM system.parts WHERE table = 't' AND active")).flat();
		await engine.stop();

		// The same in another folder of the bucket, but the parts are not to be used at once.
		const definition = [...files.list("storage/disks")].map((name) => `storage/disks/${name}`)[0]!;
		files.write(definition, stringToBytes(bytesToString(files.read(definition)).replace("/data/far/", "/data/near/")));
		files.remove("disks/far");
		files.write("disks/far/restore", stringToBytes("source_path=far\ndetached=true\n"));
		engine = await open(files, bucket);
		assert.deepEqual(await run(engine, "SELECT count() FROM t"), [[0n]]);
		// Those that were replaced have not been gone for long enough.
		const parts = (await run(engine, "SELECT name FROM system.detached_parts WHERE table = 't'")).flat();
		assert.ok(parts.includes("all_1_1_0"));
		for (const name of active) await run(engine, `ALTER STREAM t ATTACH PART '${name}'`);
		assert.deepEqual((await run(engine, sums))[0]!.slice(0, 1), [1040n]);
		await engine.stop();
	});

	test("keys that the environment or a file of the user has", async () => {
		const home = new MemoryFiles();
		home.write("home/.aws/credentials", stringToBytes("[default]\naws_access_key_id = filekey\naws_secret_access_key = s\n"));
		const environment = { HOME: "home", AWS_ACCESS_KEY_ID: "envkey", AWS_SECRET_ACCESS_KEY: "s" };
		const host = { environment, files: home, fullPath: (path: string) => path } as Partial<Host> as Host;
		for (const [option, key] of [
			["", "filekey"],
			[", use_environment_credentials = 1", "envkey"],
			[", access_key_id = 'own', secret_access_key = 's', use_environment_credentials = 1", "own"],
			[", no_sign_request = 1", undefined],
		] as const) {
			const bucket = new Bucket();
			const engine = await open(new MemoryFiles(), bucket, host);
			await run(engine, `CREATE DISK far disk(type = s3, endpoint = 'http://s3.test/data/far/'${option})`);
			assert.deepEqual([...bucket.users], [key]);
			await engine.stop();
		}
	});

	test("rows count only when all objects are there", async () => {
		const [files, bucket] = [new MemoryFiles(), new Bucket()];
		const engine = await open(files, bucket);
		await run(engine, s3("far"));
		await run(engine, `CREATE STREAM t ${table("far")}`);
		await run(engine, `INSERT INTO t (a, b, c) ${rows(10)}`);
		bucket.isFull = true;
		await assert.rejects(run(engine, `INSERT INTO t (a, b, c) ${rows(20)}`), { codeName: "S3_ERROR", message: /QuotaExceeded/ });
		assert.deepEqual(await run(engine, "SELECT count() FROM t"), [[10n]]);
		bucket.isFull = false;
		await run(engine, `INSERT INTO t (a, b, c) ${rows(20)}`);
		assert.deepEqual(await run(engine, "SELECT count() FROM t"), [[30n]]);
		await engine.stop();
	});

	test("all that is known is in the bucket", async () => {
		const bucket = new Bucket();
		const first = await open(new MemoryFiles(), bucket);
		await run(first, s3("re", "s3_plain_rewritable"));
		await run(first, `CREATE STREAM t ${table("re")}`);
		await run(first, `INSERT INTO t (a, b, c) ${rows(300)}`);
		await run(first, `INSERT INTO t (a, b, c) ${rows(300)}`);
		await run(first, "OPTIMIZE STREAM t FINAL");
		await assert.rejects(run(first, "ALTER STREAM t DELETE WHERE a = 1"), {
			codeName: "SUPPORT_IS_DISABLED",
			message: "Mutations are not supported for immutable disk 're'",
		});
		const [[uuid]] = (await run(first, "SELECT to_string(uuid) FROM system.tables WHERE name = 't'")) as [[string]];
		await first.stop();

		const second = await open(new MemoryFiles(), bucket);
		await run(second, s3("re", "s3_plain_rewritable"));
		await run(second, `ATTACH STREAM u UUID '${uuid}' ${table("re")}`);
		assert.deepEqual(await run(second, "SELECT count(), sum(a), max(b) FROM u"), [[600n, 89700n, "b99"]]);
		await second.stop();
	});

	test("a cache keeps what was read", async () => {
		const [files, bucket] = [new MemoryFiles(), new Bucket()];
		const engine = await open(files, bucket);
		await run(engine, s3("far"));
		await run(engine, "CREATE DISK near disk(type = cache, disk = 'far', path = 'near', max_size = 1000000)");
		await run(engine, `CREATE STREAM t ${table("near")}`);
		await run(engine, `INSERT INTO t (a, b, c) ${rows(1000)}`);
		await run(engine, "SELECT * FROM t");
		const count = bucket.read.length;
		assert.ok(count > 0);
		assert.equal((await run(engine, "SELECT * FROM t")).length, 1000);
		assert.equal(bucket.read.length, count);
		assert.deepEqual(await run(engine, "SHOW FILESYSTEM CACHES"), [["near"]]);
		assert.deepEqual(await run(engine, "SELECT count() > 0 FROM system.filesystem_cache"), [[1]]);
		await engine.stop();
	});

	test("a table on a web server", async () => {
		const files = new MemoryFiles();
		const writer = await open(files, new Bucket());
		await run(writer, `CREATE STREAM t ${table("default")}`);
		await run(writer, `INSERT INTO t (a, b, c) ${rows(300)}`);
		const [[uuid]] = (await run(writer, "SELECT to_string(uuid) FROM system.tables WHERE name = 't'")) as [[string]];
		await writer.stop();

		const root = files.isFolder("store") ? "" : "storage/";
		const web = async (address: string | URL | Request): Promise<Response> => {
			const path = `${root}${decodeURIComponent(new URL(String(address)).pathname.slice(1))}`;
			if (!path.endsWith("/.index"))
				return files.exists(path) ? new Response(new Uint8Array(files.read(path))) : new Response(null, { status: 404 });
			const folder = path.slice(0, -"/.index".length);
			const lines = files.list(folder).map((name) => {
				const inner = `${folder}/${name}`;
				return files.isFolder(inner) ? `${name}\t1\n` : `${name}\t0\t${files.size(inner)}\n`;
			});
			return new Response(new Uint8Array(stringToBytes(lines.join(""))));
		};
		const reader = await open(new MemoryFiles(), { fetch: web });
		await run(reader, "CREATE DISK w disk(type = web, endpoint = 'http://web.test/')");
		await run(reader, `ATTACH STREAM t UUID '${uuid}' ${table("w")}`);
		assert.deepEqual(await run(reader, "SELECT a, c FROM t WHERE b = 'b77'"), [[77, "c2"]]);
		await assert.rejects(run(reader, "INSERT INTO t (a) VALUES (1)"), { codeName: "STREAM_IS_READ_ONLY" });
		await reader.stop();
	});
});
