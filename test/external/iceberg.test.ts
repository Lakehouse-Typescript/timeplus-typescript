import assert from "node:assert/strict";
import { test } from "node:test";
import { readRecords } from "../../src/formats/avro/objects.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { TestClient } from "../system/support.ts";
import { FakeIceberg } from "./fake-iceberg.ts";
import { FakeS3 } from "./fake-s3.ts";

const keys = "use_environment_credentials = false, credential = 'k:s'";
const place = "warehouse = 's3://bucket/w', storage_endpoint = 'http://s3.test/bucket'";
const database = (more = keys): string => `CREATE DATABASE ice ENGINE = Iceberg('http://catalog.test/') SETTINGS ${place}, ${more}`;

function start(files?: MemoryFiles) {
	const objects = new FakeS3();
	const catalog = new FakeIceberg(objects);
	const client = new TestClient({ web: { fetch: catalog.fetch }, ...(files && { files }) });
	return { objects, catalog, client };
}

test("makes, fills and reads tables", async () => {
	const { objects, catalog, client } = start();
	assert.equal(await client.run(database()), "");
	const types = "id int64, name nullable(string), day date, at datetime64(6), list array(int32), price decimal(9, 2)";
	assert.equal(await client.run(`CREATE STREAM ice.t (${types})`), "");
	const row = "(1, 'a', '2024-02-03', '2024-02-03 04:05:06.789', [1, 2], 1.25)";
	assert.equal(await client.run(`INSERT INTO ice.t VALUES ${row}`, "INSERT INTO ice.t (id) VALUES (2)"), "");
	assert.equal(
		await client.run("SELECT * FROM ice.t ORDER BY id"),
		"1\ta\t2024-02-03\t2024-02-03 04:05:06.789000\t[1,2]\t1.25\n2\t\\N\t1970-01-01\t1970-01-01 00:00:00.000000\t[]\t0",
	);
	assert.equal(await client.run("SELECT count() FROM ice.t"), "2");
	assert.equal(await client.run("SELECT sum(id) FROM ice.t WHERE id > 1"), "2");
	assert.equal(await client.run("SELECT name, engine, total_rows FROM system.tables WHERE database = 'ice'"), "t\tExternalStream\t2");
	assert.equal(await client.run("DROP STREAM ice.t", "SHOW STREAMS FROM ice"), "");
	assert.equal(catalog.tables.size, 0);
	const uuid = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/;
	const names = Array.from(objects.objects.keys(), (key) =>
		key
			.replace(uuid, "U")
			.replace(/snap-\d+/, "snap-N")
			.replace(/\d+-\d+-U/, "N-U"),
	);
	const insert = ["t/data/N-U-0-00001.parquet", "t/metadata/U-m0.avro", "t/metadata/snap-N-0-U.avro"];
	assert.deepEqual(names, [...insert, ...insert]);
});

test("says what is wrong", async () => {
	const { catalog, client } = start();
	const failed = (reason: string): string =>
		`Code: 501. DB::Exception: Failed to create database, error=Cannot create Iceberg database, because ${reason}`;
	assert.ok((await client.run(database("auth_header = 'x', use_environment_credentials = false"))).startsWith("Code: "));
	catalog.isAway = true;
	assert.ok((await client.run(database())).startsWith(failed("Poco::Exception. Code: 1000, e.code() = 111, Connection refused")));
	catalog.isAway = false;
	await client.run(database());
	assert.match(await client.run("SELECT * FROM ice.nix"), /^Code: 60\. DB::Exception: Stream ice\.nix doesn't exist/);
	assert.match(await client.run("CREATE STREAM ice.t (a uint8)"), /unsigned integer types/);
	await client.run("CREATE STREAM ice.t (a int32)");
	assert.match(await client.run("CREATE STREAM ice.t (a int32)"), /^Code: 57\. DB::Exception: ExternalStream ice\.t already exists/);
	assert.match(await client.run("ALTER STREAM ice.t ADD COLUMN b int32"), /^Code: 48\./);
});

test("adds rows although others change the table", async () => {
	const { catalog, objects, client } = start();
	await client.run(database(), "CREATE STREAM ice.t (a int32)");
	// Another insert is faster, three times.
	const others: Promise<string>[] = [];
	catalog.beforeCommit = async () => {
		if (others.length === 3) return;
		const other = client.run(`INSERT INTO ice.t VALUES (${others.length + 1})`);
		others.push(other);
		await other;
	};
	const settings = "SETTINGS iceberg_commit_retry_min_wait_ms = 1, iceberg_commit_retry_num_retries = 20";
	assert.equal(await client.run(`INSERT INTO ice.t ${settings} VALUES (10)`), "");
	assert.deepEqual(await Promise.all(others), ["", "", ""]);
	assert.equal(await client.run("SELECT sum(a), count() FROM ice.t"), "16\t4");
	const { snapshots } = catalog.tables.get("t")!;
	assert.deepEqual(
		snapshots.map((one) => one["sequence-number"]),
		[1, 2, 3, 4],
	);
	const last = snapshots.at(-1) as { "manifest-list": string; summary: Record<string, string> };
	assert.equal(last.summary["total-records"], "4");
	const list = readRecords(objects.objects.get(last["manifest-list"].replace("s3://bucket/", ""))!);
	assert.deepEqual(
		list.map(({ sequence_number }) => sequence_number),
		[4n, 3n, 2n, 1n],
	);

	catalog.beforeCommit = async () => {
		catalog.tables.get("t")!["current-snapshot-id"] = "#1";
	};
	const few = "SETTINGS iceberg_commit_retry_num_retries = 0";
	const conflict = 'Failed to commit table, HTTP response code=409, body={"error":"somebody was faster"}';
	assert.equal(
		await client.run(`INSERT INTO ice.t ${few} VALUES (1)`),
		`Code: 737. DB::Exception: Iceberg commit failed after 0 retries: DB::Exception: ${conflict}. (ICEBERG_CONFLICT_ERROR)`,
	);
});

test("asks for keys, or takes those that are given", async () => {
	const { catalog, client } = start();
	await client.run(database(), "CREATE STREAM ice.t (a int32)", "INSERT INTO ice.t VALUES (1)", "DROP DATABASE ice");
	catalog.config = { "s3.access-key-id": "A", "s3.secret-access-key": "S", "s3.session-token": "T" };
	catalog.asked.length = 0;
	const vended = "use_environment_credentials = false, vended_credentials = true, auth_header = 'Authorization: Bearer x'";
	assert.equal(await client.run(database(vended), "SELECT * FROM ice.t"), "1");
	assert.equal(catalog.asked[0], "GET /v1/config?warehouse=s3%3A%2F%2Fbucket%2Fw authorization=Bearer x");
	const table = "GET /v1/pre/namespaces/ice/tables/t authorization=Bearer x x-iceberg-access-delegation=vended-credentials";
	assert.equal(catalog.asked.at(-1), table);
});

test("signs requests to a catalog of Amazon", async () => {
	const { catalog, client } = start();
	const signing = "rest_catalog_sigv4_enabled = true, rest_catalog_signing_region = 'r', rest_catalog_signing_name = 'glue'";
	assert.equal(await client.run(database(`${keys}, ${signing}`)), "");
	assert.match(catalog.asked[0]!, /authorization=AWS4-HMAC-SHA256 Credential=k\/\d{8}\/r\/glue\/aws4_request/);
});

test("is there again after a restart, also if the catalog is away", async () => {
	const files = new MemoryFiles();
	const { catalog, client } = start(files);
	await client.engine.start();
	await client.run(database(), "CREATE STREAM ice.t (a int32)", "INSERT INTO ice.t VALUES (1)");
	await client.engine.stop();
	catalog.isAway = true;
	const again = new TestClient({ web: { fetch: catalog.fetch }, files });
	await again.engine.start();
	assert.match(await again.run("SELECT 1"), /^1$/);
	catalog.isAway = false;
	assert.equal(await again.run("SELECT * FROM ice.t"), "1");
	await again.engine.stop();
});
