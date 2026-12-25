import assert from "node:assert/strict";
import { test } from "node:test";
import type { Host } from "../../src/connectors/host.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { TestClient } from "../system/support.ts";
import { FakeMySql } from "./fake-mysql.ts";
import { FakePostgres } from "./fake-postgres.ts";

async function start(host: Host, files = new MemoryFiles()): Promise<TestClient> {
	const client = new TestClient({ host, files });
	await client.engine.start();
	return client;
}

/** The tables of a server, each with the time when it was made, or its schema, and the type of its only column `n`. */
type Tables = Map<string, readonly [string, string]>;

const failed = (code: number, message: string, name: string): string => `Code: ${code}. DB::Exception: ${message}. (${name})`;
const missing = (table: string): string => failed(60, `Stream ${table} doesn't exist`, "UNKNOWN_STREAM");

function mySql(tables: Tables): FakeMySql {
	return new FakeMySql((query) => {
		if (!query.includes("INFORMATION_SCHEMA")) return [["7"]];
		const found = [...tables].filter(([name]) => !query.includes(" IN (") || query.includes(`'${name}'`));
		if (query.includes("INFORMATION_SCHEMA.TABLES")) return found.map(([name, [time]]) => [name, time]);
		return found.map(([name, [, type]]) => [name, "n", type, "0", "0", null, "10", "0", "a number"]);
	});
}

test("a database of MySQL", async () => {
	const tables: Tables = new Map([
		["a", ["2024-01-01 00:00:00", "int"]],
		["b", ["2024-01-01 00:00:00", "bigint"]],
	]);
	const server = mySql(tables);
	const files = new MemoryFiles();
	const client = await start(server, files);
	assert.equal(
		await client.run("CREATE DATABASE my ENGINE = MySQL('localhost', 'd', 'u', 'q')"),
		"Code: 501. DB::Exception: Failed to create database, error=Cannot create MySQL database, because Code: 279. DB::Exception: Connections to mysql failed: d@localhost:3306 as user u, ERROR 1045 : mysqlxx::ConnectionFailed: Access denied ((nullptr):3306). (ALL_CONNECTION_TRIES_FAILED),. (CANNOT_CREATE_DATABASE)",
	);
	assert.equal(await client.run("CREATE DATABASE my ENGINE = MySQL('localhost', concat('d', ''), 'u', 'p')"), "");
	assert.equal(
		await client.run("SHOW CREATE DATABASE my"),
		"CREATE DATABASE my\\nENGINE = MySQL(\\'localhost\\', \\'d\\', \\'u\\', \\'p\\')",
	);
	assert.equal(await client.run("SHOW STREAMS FROM my"), "a\nb");
	assert.equal(await client.run("SELECT a.n FROM my.a JOIN my.b ON a.n = b.n"), "7");
	assert.equal(
		await client.run("SHOW CREATE my.a"),
		"CREATE STREAM my.a\\n(\\n  `n` int32\\n)\\nENGINE = MySQL(\\'localhost\\', \\'d\\', \\'a\\', \\'u\\', \\'[HIDDEN]\\')",
	);

	// The columns are asked for again when the table was made again.
	server.heard.length = 0;
	await client.run("SELECT * FROM my.a");
	assert.equal(server.heard.filter((query) => query.includes("INFORMATION_SCHEMA.COLUMNS")).length, 0);
	tables.set("a", ["2024-01-02 00:00:00", "varchar(10)"]);
	assert.equal(await client.run("SELECT to_type_name(n) FROM my.a"), "string");
	server.heard.length = 0;
	assert.equal(await client.run("INSERT INTO my.a VALUES ('x')"), "");
	assert.ok(server.heard.includes("INSERT INTO `d`.`a` (`n`) VALUES ('x');"));

	assert.equal(await client.run("DETACH STREAM my.a", "SELECT * FROM my.a"), missing("my.a"));
	assert.equal(await client.run("ATTACH STREAM my.a", "SELECT * FROM my.a"), "7");
	assert.equal(await client.run("DETACH STREAM my.a", "DROP STREAM my.b", "SHOW STREAMS FROM my"), "");
	await client.run("CREATE STREAM kept (n int32) ENGINE = MergeTree ORDER BY n", "INSERT INTO kept VALUES (3)");
	for (const what of ["STREAM my.c (n int32)", "VIEW my.c AS SELECT 1", "STREAM my.c (n int32) ENGINE = MergeTree ORDER BY n"]) {
		assert.match(await client.run(`CREATE ${what}`), /^Code: 48\. DB::Exception: MySQL database engine does not support create table\./);
	}
	assert.equal(await client.run("SELECT * FROM kept"), "3");
	await client.engine.stop();

	const second = await start(server, files);
	assert.equal(await second.run("SHOW STREAMS FROM my"), "a");
	assert.equal(await second.run("ATTACH STREAM my.b", "SHOW STREAMS FROM my"), "a\nb");
	tables.delete("a");
	assert.equal(await second.run("SELECT * FROM my.a"), missing("my.a"));
	assert.equal(await second.run("SHOW CREATE my.a"), failed(60, "MySQL table d.a doesn't exist", "UNKNOWN_STREAM"));
	assert.equal(await second.run("DROP STREAM my.b", "DROP DATABASE my"), "");
	assert.equal(files.exists("metadata/my"), false);
	assert.equal(tables.size, 1);
	await second.engine.stop();
});

test("a database of PostgreSQL", async () => {
	const tables: Tables = new Map([
		["a", ["public", "integer"]],
		["b", ["s", "bigint"]],
	]);
	const server = new FakePostgres((query) => {
		if (query.includes("pg_catalog.pg_tables")) {
			return [...tables].filter(([, [schema]]) => query.includes(`'${schema}'`)).map(([name]) => [name]);
		}
		if (!query.includes("pg_attribute")) return [["7"]];
		const found = [...tables].find(([name, [schema]]) => query.includes(`relname = '${name}'`) && query.includes(`'${schema}'`));
		return found ? [["n", found[1][1], "t", "0"]] : [];
	});
	const client = await start(server);
	assert.equal(await client.run("CREATE DATABASE pg ENGINE = PostgreSQL('localhost', 'd', 'u', 'p')"), "");
	assert.equal(await client.run("CREATE DATABASE other ENGINE = PostgreSQL('localhost', 'd', 'u', 'p', 's', 1)"), "");
	assert.equal(await client.run("SHOW STREAMS FROM pg"), "a");
	assert.equal(await client.run("SELECT database, name FROM system.tables WHERE database IN ('pg', 'other')"), "other\tb\npg\ta");
	assert.equal(await client.run("SELECT n FROM pg.a WHERE n > 5"), "7");
	assert.equal(
		await client.run("SHOW CREATE other.b"),
		"CREATE STREAM other.b\\n(\\n  `n` int64\\n)\\nENGINE = PostgreSQL(\\'localhost\\', \\'d\\', \\'b\\', \\'u\\', \\'[HIDDEN]\\')",
	);
	tables.set("a", ["public", "text"]).set("b", ["s", "text"]);
	assert.equal(await client.run("SELECT to_type_name(n) FROM pg.a"), "string");
	assert.equal(await client.run("SELECT to_type_name(n) FROM other.b"), "int64");
	assert.equal(
		await client.run("DETACH STREAM pg.a PERMANENTLY"),
		failed(48, "There is no DETACH TABLE PERMANENTLY query for DatabasePostgreSQL", "NOT_IMPLEMENTED"),
	);
	assert.equal(await client.run("DROP STREAM pg.a", "EXISTS pg.a"), "0");
	assert.equal(await client.run("ATTACH STREAM pg.a", "EXISTS pg.a"), "1");
	assert.equal(await client.run("SHOW CREATE pg.x"), failed(2664, "PostgreSQL table d.x does not exist", "UNKNOWN_TABLE"));

	assert.equal(await client.run("CREATE DATABASE wrong ENGINE = PostgreSQL('localhost', 'd', 'u', 'q')"), "");
	assert.equal(await client.run("SELECT name FROM system.tables WHERE database = 'wrong'"), "");
	assert.match(await client.run("SHOW STREAMS FROM wrong"), /^Code: 614\. DB::Exception: Try 2\. Connection to `localhost:5432` failed/);
	await client.engine.stop();
});

test("a database with its address in a named collection", async () => {
	const client = await start(mySql(new Map([["a", ["2024-01-01 00:00:00", "decimal(4,2)"]]])));
	await client.run("CREATE NAMED COLLECTION c AS username = 'u', db = 'd', host = 'localhost', port = 3306");
	assert.match(
		await client.run("CREATE DATABASE my ENGINE = MySQL(c)"),
		/error=Required keys \(password\) are not specified\. All required keys: /,
	);
	assert.equal(
		await client.run("CREATE DATABASE my ENGINE = MySQL(c, password = 'p') SETTINGS mysql_datatypes_support_level = 'decimal'"),
		"",
	);
	assert.match(
		await client.run("SHOW CREATE my.a"),
		/`n` decimal\(10, 0\)\\n\)\\nENGINE = MySQL\(c, password = \\'p\\', table = \\'a\\'\)$/,
	);
	await client.engine.stop();
});
