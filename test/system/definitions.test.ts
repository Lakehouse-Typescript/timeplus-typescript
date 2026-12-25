import assert from "node:assert/strict";
import { test } from "node:test";
import { Disk } from "../../src/storage/disks/disk.ts";
import { registerDiskType } from "../../src/storage/disks/types.ts";
import { TestClient } from "./support.ts";

const gone = (name: string) => `Code: 390. DB::Exception: Stream \`${name}\` doesn't exist. (CANNOT_GET_CREATE_STREAM_QUERY)`;

test("SHOW CREATE and ATTACH know detached tables, but not detached views", async () => {
	const client = new TestClient();
	const definition = "CREATE STREAM default.t\\n(\\n  `a` int32\\n)\\nENGINE = MergeTree\\nORDER BY a\\nSETTINGS index_granularity = 8192";
	await client.run("CREATE STREAM t (a int32) ENGINE = MergeTree ORDER BY a", "INSERT INTO t VALUES (1)", "DETACH STREAM t");
	assert.equal(await client.run("SHOW CREATE t"), definition);
	assert.equal(
		await client.run("CREATE STREAM t (a int32) ENGINE = Memory"),
		"Code: 57. DB::Exception: Metadata `default`.`t` already exists (detached). (STREAM_ALREADY_EXISTS)",
	);
	assert.equal(await client.run("ATTACH STREAM t", "SELECT a FROM t"), "1");
	assert.equal(await client.run("CREATE VIEW v AS SELECT 1 AS a", "DETACH VIEW v", "SHOW CREATE v"), gone("v"));
	assert.equal(await client.run("ATTACH STREAM v"), gone("v"));
	assert.equal(await client.run("CREATE VIEW v AS SELECT 2 AS a", "SELECT a FROM v"), "2");
});

test("Databases in memory keep the definitions of detached tables", async () => {
	const client = new TestClient();
	await client.run("CREATE DATABASE m ENGINE = Memory", "CREATE STREAM m.t (a int32) ENGINE = Memory", "DETACH STREAM m.t");
	assert.equal(await client.run("SHOW CREATE STREAM m.t"), "CREATE STREAM m.t\\n(\\n  `a` int32\\n)\\nENGINE = Memory");
	assert.equal(await client.run("ATTACH STREAM m.t", "EXISTS STREAM m.t"), "1");
	const unknown = "Code: 60. DB::Exception: There is no metadata of stream x in database m. (UNKNOWN_STREAM)";
	assert.equal(await client.run("SHOW CREATE STREAM m.x"), unknown);
	assert.equal(await client.run("ATTACH STREAM m.x"), unknown);
});

test("DETACH, TRUNCATE and ALTER take a view for a stream if its query never ends", async () => {
	const client = new TestClient();
	await client.run("CREATE STREAM s (a int32)", "CREATE VIEW v AS SELECT a FROM s", "CREATE VIEW t AS SELECT a FROM table(s)");
	assert.equal(await client.run("DETACH VIEW v"), "Code: 48. DB::Exception: DETACH STREAM is not supported. (NOT_IMPLEMENTED)");
	assert.equal(await client.run("TRUNCATE VIEW v"), "Code: 62. DB::Exception: TRUNCATE STREAM is not supported. (SYNTAX_ERROR)");
	assert.equal(
		await client.run("TRUNCATE VIEW t"),
		"Code: 48. DB::Exception: Truncate is not supported by storage View. (NOT_IMPLEMENTED)",
	);
	const notAllowed = "Code: 48. DB::Exception: ALTER STREAM command 'DELETE' is not allowed. (NOT_IMPLEMENTED)";
	assert.equal(await client.run("ALTER STREAM v DELETE WHERE a = 1"), notAllowed);
	assert.equal(await client.run("DETACH VIEW t"), "");
	await client.run("CREATE STREAM n (a int32) ENGINE = Null");
	assert.equal(
		await client.run("TRUNCATE STREAM n"),
		"Code: 48. DB::Exception: Truncate is not supported by storage Null. (NOT_IMPLEMENTED)",
	);
});

test("ATTACH … FROM takes the folder of the data out of the user files", async () => {
	const client = new TestClient();
	const { engine } = client;
	await client.run("CREATE STREAM a (x int32) ENGINE = MergeTree ORDER BY x", "INSERT INTO a VALUES (1), (2)");
	const { dataPath } = engine.catalog.get({ database: "default", name: "a" });
	for (const file of engine.files.list(dataPath!)) {
		if (file.startsWith("all_")) engine.files.rename(`${dataPath}/${file}`, `user_files/moved/${file}`);
	}
	const attach = (path: string, engineName = "MergeTree ORDER BY x") => `ATTACH STREAM b FROM '${path}' (x int32) ENGINE = ${engineName}`;
	assert.match(
		await client.run(attach("../moved")),
		/^Code: 481\. DB::Exception: Data directory .* must be inside .* to attach it\. \(PATH_ACCESS_DENIED\)$/,
	);
	assert.equal(
		await client.run(attach("other", "Memory")),
		"Code: 48. DB::Exception: ATTACH ... FROM ... query is not supported for Memory engine, because such streams do not store any data on disk. Use CREATE instead. (NOT_IMPLEMENTED)",
	);
	assert.equal(await client.run(attach("moved"), "SELECT x FROM b ORDER BY x"), "1\n2");
	assert.equal(engine.files.exists("user_files/moved"), false);
});

test("Settings of the server limit what one statement may drop", async () => {
	const limits = { max_table_size_to_drop: "100", max_partition_size_to_drop: "200" };
	const client = new TestClient({ serverSettings: new Map(Object.entries(limits)) });
	await client.run(
		"CREATE STREAM t (a int32, b string) ENGINE = MergeTree ORDER BY a PARTITION BY a % 2",
		"INSERT INTO t SELECT number, to_string(rand()) FROM numbers(1000)",
	);
	assert.match(
		await client.run("DROP STREAM t"),
		/^Code: 359\. DB::Exception: Stream or Partition in default\.t was not dropped\..*\(100\.00 B\)/s,
	);
	assert.match(await client.run("TRUNCATE STREAM t"), /^Code: 359\. /);
	const partition = "ALTER STREAM t DROP PARTITION 0";
	assert.match(await client.run(`${partition} SETTINGS force_drop_big_stream = 1`), /^Code: 359\. .*\(200\.00 B\)/s);
	client.engine.files.write("flags/force_drop_table", new Uint8Array());
	assert.equal(await client.run(partition), "");
	assert.equal(client.engine.files.exists("flags/force_drop_table"), false);
	assert.equal(await client.run("DROP STREAM t SETTINGS force_drop_big_stream = 1", "EXISTS STREAM t"), "0");
});

test("Tables on disks whose files stay as they are can only be read and dropped", async () => {
	registerDiskType(
		"fixed",
		(name, _config, { files }) => new Disk({ name, files, path: "", kind: { type: "ObjectStorage", writeOnce: true } }),
	);
	const client = new TestClient();
	const settings = "SETTINGS disk = disk(type = 'fixed')";
	assert.equal(await client.run(`CREATE STREAM t (a int32) ENGINE = MergeTree ORDER BY a ${settings}`), "");
	const readOnly = "Code: 242. DB::Exception: Stream is read-only. (STREAM_IS_READ_ONLY)";
	assert.equal(await client.run("TRUNCATE STREAM t"), readOnly);
	assert.equal(await client.run("ALTER STREAM t ADD COLUMN b int32"), readOnly);
	assert.equal(await client.run("DELETE FROM t WHERE a = 1"), readOnly);
	assert.equal(await client.run("SELECT count() FROM t"), "0");
	assert.equal(await client.run("DROP STREAM t"), "");
});
