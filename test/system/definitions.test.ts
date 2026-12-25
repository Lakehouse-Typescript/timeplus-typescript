import assert from "node:assert/strict";
import { test } from "node:test";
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
