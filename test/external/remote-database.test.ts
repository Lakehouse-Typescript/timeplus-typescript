import assert from "node:assert/strict";
import { test } from "node:test";
import { Block } from "../../src/common/block.ts";
import { DbError } from "../../src/common/errors.ts";
import type { QueryContext } from "../../src/interpreter/context.ts";
import type { DatabaseChanges } from "../../src/storage/catalog.ts";
import { RemoteDatabase, registerDatabaseEngine } from "../../src/storage/external/database.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { RowsTable } from "../../src/storage/rows-table.ts";
import { types } from "../../src/types/index.ts";
import { TestClient } from "../system/support.ts";

/** What the other server has: the numbers in the only column of each table. */
const server = new Map<string, number[]>();
/** What it was asked. */
let asked: string[] = [];

/** Stands for an engine that asks another server. */
class FarDatabase extends RemoteDatabase {
	readonly engine = "Iceberg";
	declare readonly changes?: DatabaseChanges;

	async open(_context: QueryContext, isNew: boolean): Promise<void> {
		asked.push(isNew ? "new" : "old");
		if (isNew && server.size === 0) throw new DbError("CANNOT_CREATE_DATABASE", "Nobody is there");
	}

	async fetch(names: ReadonlySet<string> | undefined): Promise<void> {
		asked.push(names ? [...names].sort().join() : "*");
		for (const name of names ?? new Set([...server.keys(), ...this.tables.keys()])) {
			const rows = server.get(name);
			const block = rows && new Block([{ name: "n", type: types.uint32, column: types.uint32.columnOf(rows) }], rows.length);
			if (block) this.tables.set(name, RowsTable.of({ database: this.name, name }, block, "Far"));
			else this.tables.delete(name);
		}
	}

	async shutdown(): Promise<void> {
		asked.push("shutdown");
	}
}

registerDatabaseEngine("Iceberg", (definition) => new FarDatabase(definition));

const create = "CREATE DATABASE far ENGINE = Iceberg('x')";

/** The answer, and what the other server was asked for it. */
async function ask(client: TestClient, ...statements: string[]): Promise<[string, ...string[]]> {
	asked = [];
	const answer = await client.run(...statements);
	return [answer, ...asked];
}

test("tables of another server are asked for before each statement", async () => {
	const client = new TestClient();
	server.clear();
	assert.deepEqual(await ask(client, create), [
		"Code: 501. DB::Exception: Failed to create database, error=Nobody is there. (CANNOT_CREATE_DATABASE)",
		"new",
	]);
	server.set("a", [1, 2]).set("b", [2, 3]);
	assert.deepEqual(await ask(client, create), ["", "new"]);
	assert.deepEqual(await ask(client, "SELECT * FROM far.a"), ["1\n2", "a"]);
	assert.deepEqual(await ask(client, "SELECT a.n FROM far.a JOIN far.b ON a.n = b.n"), ["2", "a,b"]);
	assert.deepEqual(await ask(client, "SELECT n FROM far.a WHERE n IN far.b"), ["2", "a,b"]);
	assert.deepEqual(await ask(client, "SELECT n FROM far.a WHERE n IN (SELECT n + 0 FROM far.b)"), ["2", "a,b"]);
	assert.deepEqual(await ask(client, "WITH x AS (SELECT n FROM far.b) SELECT * FROM (SELECT * FROM x UNION ALL SELECT * FROM far.b)"), [
		"2\n3\n2\n3",
		"b",
	]);
	assert.deepEqual(await ask(client, "DESCRIBE far.b"), ["n\tuint32", "b"]);
	server.delete("b");
	assert.deepEqual(await ask(client, "EXISTS far.b"), ["0", "b"]);
	assert.deepEqual(await ask(client, "SELECT * FROM far.b"), [
		"Code: 60. DB::Exception: Stream far.b doesn't exist. (UNKNOWN_STREAM)",
		"b",
	]);
	assert.deepEqual(await ask(client, "SELECT 1"), ["1"]);
});

test("lists of tables ask for all, unless they are about another database", async () => {
	const client = new TestClient();
	server.clear();
	server.set("a", [1]).set("b", [2]);
	await client.run(create);
	assert.deepEqual(await ask(client, "SHOW STREAMS FROM far"), ["a\nb", "*"]);
	assert.deepEqual(await ask(client, "SELECT name FROM system.tables WHERE database = 'far'"), ["a\nb", "*"]);
	assert.deepEqual(await ask(client, "SELECT count() FROM system.columns WHERE database = 'far'"), ["2", "*"]);
	assert.deepEqual(await ask(client, "SELECT name FROM system.tables WHERE database = 'default'"), [""]);
});

test("views find the tables, and the tables stay when the database goes", async () => {
	const client = new TestClient();
	server.clear();
	server.set("a", [1]);
	await client.run(create);
	await client.run("CREATE VIEW v AS SELECT n + 1 AS m FROM far.a");
	server.set("a", [5]);
	assert.deepEqual(await ask(client, "SELECT * FROM v"), ["6", "a"]);
	await client.run("DROP VIEW v", "CREATE STREAM t (n uint32) ENGINE = Memory");
	assert.deepEqual(await ask(client, "INSERT INTO t SELECT n FROM far.a"), ["", "a"]);
	assert.equal(await client.run("SELECT n FROM t"), "5");
	assert.deepEqual(await ask(client, "DROP STREAM far.a"), [
		"Code: 48. DB::Exception: There is no DROP TABLE query for DatabaseIceberg. (NOT_IMPLEMENTED)",
		"a",
	]);
	assert.deepEqual(await ask(client, "DROP DATABASE far"), ["", "shutdown"]);
	assert.equal(server.size, 1);
});

test("a database is there again after a start, also if its server is not", async () => {
	const files = new MemoryFiles();
	server.clear();
	server.set("a", [1]);
	const first = new TestClient({ files });
	await first.run(create, "CREATE VIEW v AS SELECT n FROM far.a");
	await first.engine.stop();
	server.clear();
	const second = new TestClient({ files });
	await second.engine.start();
	assert.equal(await second.run("SHOW DATABASES LIKE 'far'"), "far");
	server.set("a", [7]);
	assert.equal(await second.run("SELECT * FROM v"), "7");
	await second.engine.stop();
});
