import assert from "node:assert/strict";
import { test } from "node:test";
import type { Host } from "../../src/connectors/host.ts";
import { cachedAnswer, nativeAnswer } from "../../src/connectors/mysql/passwords.ts";
import { Pool, type Poolable, takeFrom } from "../../src/connectors/pool.ts";
import { errorFrom } from "../../src/connectors/postgresql/errors.ts";
import { TestClient } from "../system/support.ts";
import { FakeClickHouse } from "./fake-clickhouse.ts";
import { FakeMySql } from "./fake-mysql.ts";
import { FakePostgres } from "./fake-postgres.ts";

async function start(host?: Host): Promise<TestClient> {
	const client = new TestClient(host && { host });
	await client.engine.start();
	return client;
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

test("answers of the plugins of MySQL", () => {
	const salt = "abcdefghijklmnopqrst";
	assert.equal(hex(nativeAnswer("my@pass", salt)), "f51bbeb58a4f7d4f6f28a95640c35e197c429fc8");
	assert.equal(hex(cachedAnswer("my@pass", salt)), "7b76c4b5fac78894b799777e4541f7e8839d39b97f9170be15ad1934a3423063");
	assert.equal(nativeAnswer("", salt).length, 0);
});

test("a table of MySQL", async () => {
	const columns = [
		["t", "id", "int", "0", "0", null, "10", "0", "the key"],
		["t", "s", "varchar(10)", "1", "0", "10", null, null, ""],
		["t", "d", "date", "1", "0", null, null, null, ""],
	];
	const server = new FakeMySql((query) => {
		if (query.includes("INFORMATION_SCHEMA")) return query.includes("'t'") ? columns : [];
		return query.includes("`id` = 7")
			? new Error("gone")
			: [
					["1", "a\tb", "2024-02-03"],
					["-2", null, "0000-00-00"],
				].map((row) => row.slice(0, query.split("`, `").length));
	});
	const client = await start(server);
	const mysql = "type = 'mysql', address = 'localhost', user = 'u', database = 'd'";
	assert.equal(await client.run(`CREATE EXTERNAL TABLE t SETTINGS ${mysql}, password = 'p'`), "");
	assert.equal(await client.run("DESCRIBE t"), "id\tint32\t\t\tthe key\t\t\ns\tnullable(string)\t\t\t\t\t\nd\tnullable(date)");
	assert.equal(await client.run("SELECT * FROM t"), "1\ta\\tb\t2024-02-03\n-2\t\\N\t1970-01-01");
	server.heard.length = 0;
	await client.run("SELECT id FROM t WHERE id < 5 AND (s LIKE 'a%' OR s IS NULL) AND length(s) < 3 AND d >= '2024-01-01'::date");
	assert.deepEqual(server.heard, [
		"SELECT `id`, `s`, `d` FROM `d`.`t` WHERE (`id` < 5) AND ((`s` LIKE 'a%') OR (`s` IS NULL)) AND (`d` >= '2024-01-01')",
	]);
	assert.equal(
		await client.run("SELECT id FROM t WHERE id = 7"),
		"Poco::Exception. Code: 1000, e.code() = 1146, mysqlxx::BadQuery: gone while executing query: 'SELECT `id` FROM `d`.`t` WHERE `id` = 7' (localhost:3306)",
	);
	server.heard.length = 0;
	await client.run("INSERT INTO t (id, s) VALUES (1, 'it''s'), (2, NULL)");
	assert.deepEqual(server.heard, ["START TRANSACTION", "INSERT INTO `d`.`t` (`id`, `s`) VALUES (1,'it\\'s'),(2,NULL);", "COMMIT"]);
	assert.equal(
		await client.run(`CREATE EXTERNAL TABLE x SETTINGS ${mysql}, password = 'q'`),
		"Code: 279. DB::Exception: Failed to create stream 'default.x', error=Connections to mysql failed: d@localhost:3306 as user u, ERROR 1045 : mysqlxx::ConnectionFailed: Access denied ((nullptr):3306). (ALL_CONNECTION_TRIES_FAILED)",
	);
	assert.match(await client.run(`CREATE EXTERNAL TABLE x SETTINGS ${mysql}, password = 'p'`), /MySQL table `d`.`x` doesn't exist/);
	await client.engine.stop();
});

test("a table of PostgreSQL", async () => {
	const columns = [
		["id", "integer", "t", "0"],
		["b", "boolean", "f", "0"],
		["n", "numeric(9,2)", "f", "0"],
		["a", "text[]", "f", "0"],
	];
	const server = new FakePostgres((query) => {
		if (query.includes("pg_attribute")) return query.includes("relname = 't'") ? columns : [];
		if (query.includes("array_ndims")) return [["f", "2"]];
		if (query.includes("7")) return new Error("gone");
		return [
			["1", "t", "1.5", '{{x,"a\\\\"b",NULL},{"",y,z}}'],
			["2", null, null, null],
		];
	});
	const client = await start(server);
	const postgres = "type = 'postgresql', address = 'localhost', user = 'u', database = 'd'";
	assert.equal(await client.run(`CREATE EXTERNAL TABLE t SETTINGS ${postgres}, password = 'p'`), "");
	assert.equal(
		(await client.run("DESCRIBE t")).replaceAll(/\t+$/gm, ""),
		"id\tint32\nb\tnullable(uint8)\nn\tnullable(decimal(9, 2))\na\tarray(array(nullable(string)))",
	);
	assert.equal(await client.run("SELECT * FROM t"), "1\t1\t1.5\t[['x','a\"b',NULL],['','y','z']]\n2\t\\N\t\\N\t[]");
	server.heard.length = 0;
	assert.equal(
		await client.run("SELECT id, b, n, a FROM t WHERE id = 7 AND a != [['it''s']]"),
		"std::exception. Code: 1001, type: pqxx::undefined_table, e.what() = ERROR:  gone\n",
	);
	assert.deepEqual(server.heard, ['COPY (SELECT "id", "b", "n", "a" FROM "t" WHERE "id" = 7) TO STDOUT']);
	server.heard.length = 0;
	await client.run("INSERT INTO t VALUES (1, 1, 2.25, [['a\tb', NULL, 'q\"']]), (2, NULL, 0, [])");
	assert.deepEqual(server.heard, [
		"BEGIN",
		'COPY "t" ("id", "b", "n", "a") FROM STDIN',
		'1\t1\t2.25\t{{"a\\tb",NULL,"q\\\\""}}\n2\t\\N\t0\t{}\n',
		"COMMIT",
	]);
	assert.equal(
		await client.run(`CREATE EXTERNAL TABLE x SETTINGS ${postgres}, password = 'q'`),
		"Code: 614. DB::Exception: Failed to create stream 'default.x', error=Try 2. Connection to `localhost:5432` failed with error: connection to server at \"localhost\", port 5432 failed: ERROR:  wrong password\n\n. (POSTGRESQL_CONNECTION_FAILURE)",
	);
	assert.match(await client.run(`CREATE EXTERNAL TABLE x SETTINGS ${postgres}, password = 'p'`), /PostgreSQL table x does not exist/);
	await client.engine.stop();
});

test("errors of PostgreSQL show the place in the query", () => {
	const fields = new Map(Object.entries({ S: "ERROR", C: "42703", M: 'column "nope" does not exist', P: "72", H: "Try another." }));
	const query = `SELECT 1,\n       ${"x, ".repeat(18)}nope FROM a_table_with_a_rather_long_name`;
	assert.equal(
		errorFrom(fields, query).message,
		'ERROR:  column "nope" does not exist\nLINE 2: ..., x, x, x, x, x, x, x, x, x, x, x, x, x, x, x, x, nope FROM ...\n                                                             ^\nHINT:  Try another.\n',
	);
});

test("connections are used again, up to a number of them", async () => {
	const made: { isFree: boolean; isOpen: boolean }[] = [];
	const open = async (): Promise<Poolable> => {
		const connection = { isFree: true, isOpen: true };
		made.push(connection);
		return {
			get isFree() {
				return connection.isFree;
			},
			ping: async () => connection.isOpen,
			close: () => {
				connection.isOpen = false;
			},
		};
	};
	const pool = new Pool(1, open);
	const first = (await pool.take(0))!;
	assert.equal(await pool.take(5), undefined);
	const second = pool.take(1000);
	first.release();
	(await second)!.release();
	assert.equal(made.length, 1);
	// Something is underway, so that nobody else can use it.
	const third = (await pool.take(0))!;
	made[0]!.isFree = false;
	third.release();
	assert.deepEqual(made, [{ isFree: false, isOpen: false }]);
	(await pool.take(0))!.release();
	assert.equal(made.length, 2);

	const broken = new Pool<Poolable>(1, () => Promise.reject(new Error("away")));
	const failures: string[] = [];
	const failed = (_server: unknown, attempt: number, error?: unknown): void => {
		failures.push(`${attempt} ${(error as Error).message}`);
	};
	const servers = [
		{ pool: broken, priority: 0 },
		{ pool, priority: 1 },
	];
	(await takeFrom(servers, { tries: 2, patience: 0, failed }))!.release();
	assert.equal(await takeFrom([servers[0]!], { tries: 2, patience: 0, failed }), undefined);
	assert.deepEqual(failures, ["1 away", "1 away", "2 away"]);
	pool.close();
	assert.equal(made[1]!.isOpen, false);
});

test("a table of ClickHouse", async () => {
	const behind = await start();
	await behind.run("CREATE DATABASE d");
	await behind.run(
		"CREATE STREAM d.t (id int32, `a b` nullable(string), l array(low_cardinality(string)), e enum8('x' = 1)) ENGINE = Memory",
	);
	const server = new FakeClickHouse(behind.engine);
	const client = await start(server);
	const clickhouse = "type = 'clickhouse', address = 'localhost:9000', user = 'u', database = 'd'";
	assert.equal(await client.run(`CREATE EXTERNAL TABLE t SETTINGS ${clickhouse}, password = 'p'`), "");
	assert.equal(
		await client.run("SELECT name, type FROM system.columns WHERE table = 't'"),
		"id\tint32\na b\tnullable(string)\nl\tarray(low_cardinality(string))\ne\tenum8(\\'x\\' = 1)",
	);
	await client.run("INSERT INTO t VALUES (1, NULL, ['p', 'q', 'p'], 'x')");
	assert.deepEqual(server.types, ["Int32", "Nullable(String)", "Array(LowCardinality(String))", "Enum8('x' = 1)"]);
	await client.run("INSERT INTO t (id) SELECT number FROM numbers(4) WHERE number > 1 SETTINGS max_block_size = 1");
	assert.equal(await client.run("SELECT * FROM t ORDER BY id"), "1\t\\N\t['p','q','p']\tx\n2\t\\N\t[]\tx\n3\t\\N\t[]\tx");
	assert.deepEqual(server.heard, [
		"hello proton Proton 3.0 54460 d u",
		"DESCRIBE TABLE d.t",
		"INSERT INTO d.t (id, `a b`, l, e) VALUES",
		"INSERT INTO d.t (id) VALUES",
		"SELECT id, `a b`, l, e FROM d.t",
	]);
	await behind.run("DROP STREAM d.t");
	assert.equal(
		await client.run("SELECT id FROM t"),
		"Code: 60. DB::Exception: Received from localhost:9000. DB::Exception: Stream d.t doesn't exist. (UNKNOWN_STREAM).: While executing ClickHouseSource. (UNKNOWN_STREAM)",
	);
	const create = `CREATE EXTERNAL TABLE x SETTINGS ${clickhouse}`;
	assert.match(await client.run(create), /^Code: 1001. DB::Exception: Received from localhost:9000. .*Authentication failed/);
	assert.equal(
		await client.run(create.replace("9000", "1")),
		"Code: 210. DB::NetException: Connection refused (localhost:1). (NETWORK_ERROR)",
	);
	for (const { engine } of [client, behind]) await engine.stop();
});
