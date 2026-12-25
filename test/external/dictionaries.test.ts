import assert from "node:assert/strict";
import { test } from "node:test";
import type { Host } from "../../src/connectors/host.ts";
import { TestClient } from "../system/support.ts";
import { FakeClickHouse } from "./fake-clickhouse.ts";
import { FakeMySql } from "./fake-mysql.ts";
import { FakePostgres } from "./fake-postgres.ts";

async function start(host?: Host): Promise<TestClient> {
	const client = new TestClient(host && { host });
	await client.engine.start();
	return client;
}

const create = (name: string, columns: string, key: string, source: string, layout: string): string =>
	`CREATE DICTIONARY ${name} (${columns}) PRIMARY KEY ${key} SOURCE(${source}) LAYOUT(${layout})${layout.includes("DIRECT") ? "" : " LIFETIME(0)"}`;

test("dictionaries over MySQL", async () => {
	const server = new FakeMySql((query) => {
		if (query.includes("nope")) return new Error("There is no table");
		if (query.includes("1 = 0")) return [];
		return query.includes("`b`")
			? [["1", "x", "one"]]
			: [
					["1", "one"],
					["2", null],
				];
	});
	const client = await start(server);
	const place = "HOST 'localhost' PORT 3306 USER 'u' PASSWORD 'p' DB 'd'";
	await client.run(create("kept", "id uint64, v string DEFAULT '-'", "id", `MYSQL(${place} TABLE 't')`, "HASHED()"));
	assert.equal(await client.run("SELECT dict_get('kept', 'v', number) FROM numbers(1, 3)"), "one\n-\n-");
	await client.run(create("asked", "a int32, b string, v string", "a, b", `MYSQL(${place} TABLE 't')`, "COMPLEX_KEY_DIRECT()"));
	assert.equal(await client.run("SELECT dict_get('asked', 'v', (to_int32(number), 'x')) FROM numbers(1, 2)"), "one");
	await client.run(create("wrong", "id uint64, v string", "id", `MYSQL(${place} TABLE 'nope')`, "DIRECT()"));
	// The table is asked before the first row comes.
	const join = "SELECT v FROM (SELECT to_uint64(1) AS k WHERE sleep(0) = 5) AS l JOIN wrong ON k = id SETTINGS join_algorithm = 'direct'";
	assert.match(await client.run(join), /BadQuery: There is no table while executing query: '.* WHERE 1 = 0;' \(localhost:3306\)$/);
	assert.deepEqual(server.heard, [
		"SELECT `id`, `v` FROM `d`.`t`;",
		"SELECT `a`, `b`, `v` FROM `d`.`t` WHERE (`a`=1 AND `b`='x') OR (`a`=2 AND `b`='x');",
		"SELECT `id`, `v` FROM `d`.`nope` WHERE 1 = 0;",
	]);
	await client.run(create("away", "id uint64, v string", "id", `MYSQL(${place.replace("3306", "1")} TABLE 't')`, "DIRECT()"));
	assert.equal(
		await client.run("SELECT dict_get('away', 'v', 1)"),
		"Code: 279. DB::Exception: Connections to mysql failed: d@localhost:1 as user u, ERROR 2002 : mysqlxx::ConnectionFailed: Can't connect to MySQL server on 'localhost' (115) ((nullptr):0): While executing MySQL: While executing SourceFromQueryPipeline. (ALL_CONNECTION_TRIES_FAILED)",
	);
	await client.run(create("nobody", "id uint64, v string", "id", "MYSQL(HOST 'localhost' PORT 3306 DB 'd' TABLE 't')", "FLAT()"));
	assert.equal(
		await client.run("SELECT dict_get('nobody', 'v', 1)"),
		"Poco::Exception. Code: 1000, e.code() = 0, Not found: dictionary.source.mysql.user",
	);
	await client.engine.stop();
});

test("options of dictionaries over MySQL", async () => {
	const server = new FakeMySql((query) => {
		if (query.includes("lost")) throw new Error("The server goes away");
		return [["1", "one"]];
	});
	server.socket = "/run/my.sock";
	const client = await start(server);
	const structure = "id uint64, v string";
	const get = async (source: string): Promise<string> => {
		await client.run("DROP DICTIONARY IF EXISTS d", create("d", structure, "id", source, "FLAT()"));
		return client.run("SELECT dict_get('d', 'v', 1)");
	};
	const user = "USER 'u' PASSWORD 'p' DB 'd'";
	const place = `HOST '127.0.0.1' PORT 3306 ${user}`;
	assert.equal(await get(`MYSQL(HOST 'localhost' SOCKET '/run/my.sock' ${user} TABLE 't')`), "one");
	assert.match(
		await get(`MYSQL(HOST 'localhost' SOCKET '/run/no.sock' ${user} TABLE 't')`),
		/d@localhost:0 as user u, ERROR 2002 : .* Can't connect to local MySQL server through socket '\/run\/no\.sock' \(2\) \(\(nullptr\):0\)/,
	);
	assert.match(await get(`MYSQL(${place} TABLE 't' OPT_RECONNECT 'x')`), /Syntax error: Cannot convert to boolean: x$/);

	// How often a query is sent before a server that goes away counts as lost.
	for (const [option, times] of [["", 4] as const, ["FAIL_ON_CONNECTION_LOSS 1", 2] as const]) {
		server.heard.length = 0;
		assert.match(await get(`MYSQL(${place} TABLE 'lost' ${option})`), /Lost connection to server during query/);
		assert.equal(server.heard.length, times);
	}

	const inCollection = async (values: string, options = "TABLE 't'"): Promise<string> => {
		await client.run("DROP NAMED COLLECTION IF EXISTS c", `CREATE NAMED COLLECTION c AS ${values}`);
		return get(`MYSQL(NAME 'c' ${options})`);
	};
	const values = "host = '127.0.0.1', port = 3306, user = 'u', password = 'p', database = 'd'";
	assert.equal(await inCollection(`${values}, query = 'SELECT 1, 2'`, ""), "one");
	assert.match(await inCollection(`${values}, connection_pool_size = 0`), /^Code: 36\. .*Connection pool cannot have zero size/);
	assert.match(await inCollection(`${values}, connect_timeout = 'x'`), /expected 'eof' before: 'x'/);
	assert.match(await inCollection(`${values}, zz = 1`), /Unexpected key zz in named collection\. Required keys: , optional keys: close_c/);
	assert.match(await inCollection("host = '127.0.0.1', user = 'u', password = 'p'"), /^Code: 36\. .*No such key `port`/);
	assert.match(await inCollection(values, "TABLE 't' UPDATE_LAG 'x'"), /Cannot extract UInt64 from update_lag/);
	await client.engine.stop();
});

test("dictionaries over PostgreSQL", async () => {
	const server = new FakePostgres((query) =>
		query.includes("nope")
			? new Error("There is no table")
			: [
					["1", "one"],
					["2", null],
				],
	);
	const client = await start(server);
	const place = "HOST 'localhost' PORT 5432 USER 'u' PASSWORD 'p' DB 'd'";
	await client.run(create("kept", "id uint64, v string DEFAULT '-'", "id", `POSTGRESQL(${place} TABLE 's.t' WHERE 'v > 1')`, "HASHED()"));
	assert.equal(await client.run("SELECT dict_get('kept', 'v', number) FROM numbers(1, 3)"), "one\n-\n-");
	await client.run(create("wrong", "id uint64, v string", "id", `POSTGRESQL(${place} TABLE 'nope')`, "HASHED()"));
	assert.match(
		await client.run("SELECT dict_get('wrong', 'v', 1)"),
		/^Code: 156\. DB::Exception: Failed to load dictionary '[-\w]+': std::exception\. .*There is no table.*\. \(DICTIONARIES_WAS_NOT_LOADED\)$/s,
	);
	const queries = server.heard.filter((query) => query.startsWith("COPY"));
	assert.deepEqual(queries, [
		'COPY (SELECT "id", "v" FROM "s"."t" WHERE v > 1) TO STDOUT',
		'COPY (SELECT "id", "v" FROM "nope") TO STDOUT',
	]);
	await client.engine.stop();
});

test("dictionaries over ClickHouse", async () => {
	const behind = await start();
	await behind.run("CREATE DATABASE d");
	await behind.run("CREATE STREAM d.t (id uint64, v string) ENGINE = Memory");
	await behind.run("INSERT INTO d.t VALUES (1, 'one'), (2, 'two')");
	const client = await start(new FakeClickHouse(behind.engine));
	const place = "HOST 'localhost' PORT 9000 USER 'u' PASSWORD 'p' DB 'd'";
	await client.run(create("one", "id uint64, v string", "id", `CLICKHOUSE(${place} TABLE 't')`, "DIRECT()"));
	assert.equal(await client.run("SELECT dict_get('one', 'v', number) FROM numbers(3)"), "\none\ntwo");
	await behind.run("DROP STREAM d.t");
	assert.equal(
		await client.run("SELECT dict_get('one', 'v', 1)"),
		"Code: 60. DB::Exception: Received from localhost:9000. DB::Exception: Stream d.t doesn't exist. (UNKNOWN_STREAM).: While executing ClickHouseSource: While executing SourceFromQueryPipeline. (UNKNOWN_STREAM)",
	);
	for (const { engine } of [client, behind]) await engine.stop();
});
