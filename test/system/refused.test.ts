import assert from "node:assert/strict";
import { test } from "node:test";
import { Server } from "../access/support.ts";
import { TestClient } from "./support.ts";

test("WATCH names the engine that cannot do it", async () => {
	const client = new TestClient();
	await client.run(
		"CREATE STREAM m (a int32) ENGINE = MergeTree ORDER BY a",
		"CREATE VIEW v AS SELECT a FROM m",
		"CREATE STREAM s (a int32)",
	);
	const refusal = (engine: string): string =>
		`Code: 48. DB::Exception: Method watch is not supported by storage ${engine}. (NOT_IMPLEMENTED)`;
	const engines = { "m EVENTS": "MergeTree", "default.v": "View", "s LIMIT 1": "Stream", "system.one": "SystemOne" };
	for (const [target, engine] of Object.entries(engines)) assert.equal(await client.run(`WATCH ${target}`), refusal(engine));
	assert.equal(await client.run("INSERT INTO m WATCH s"), refusal("Stream"));
	assert.equal(await client.run("WATCH x"), "Code: 60. DB::Exception: Stream default.x doesn't exist. (UNKNOWN_STREAM)");
	assert.equal(await client.run("WATCH d.x"), "Code: 81. DB::Exception: Database d doesn't exist. (UNKNOWN_DATABASE)");
	await client.engine.stop();
});

test("BACKUP and RESTORE say what to do instead", async () => {
	const client = new TestClient();
	const targets = [
		"BACKUP DATABASE default TO File('/x/')",
		"RESTORE TABLE a INTO b FROM Disk('d', 'x/') SETTINGS base_backup = File('/y/')",
	];
	for (const sql of targets) {
		const [word] = sql.split(" ");
		assert.match(await client.run(sql), new RegExp(`^Code: 48\\. DB::Exception: ${word} is not supported: .*copy its data folder`));
	}
});

test("BACKUP takes the right to read all that it names, RESTORE that to write", async () => {
	const server = new Server();
	await server.prepare(
		"CREATE DATABASE d",
		"CREATE STREAM d.a (x int8) ENGINE = Memory",
		"CREATE STREAM d.b (x int8) ENGINE = Memory",
		"CREATE USER u",
	);
	const missing = async (what: string): Promise<string | undefined> => {
		const answer = await server.as("u", `${what} File('/x/')`);
		return /necessary to have grant (.*?)\. \(ACCESS_DENIED\)/.exec(answer)?.[1] ?? /[A-Z_]+(?=\)$)/.exec(answer)?.[0];
	};
	assert.equal(await missing("BACKUP TABLE d.a TO"), "SELECT ON d.a");
	await server.prepare("GRANT SELECT ON d.a TO u");
	assert.equal(await missing("BACKUP TABLE d.a TO"), "NOT_IMPLEMENTED");
	assert.equal(await missing("BACKUP TABLE d.a, DICTIONARY d.b TO"), "SELECT ON d.b");
	assert.equal(await missing("BACKUP DATABASE d TO"), "SHOW TABLES ON d.*");
	assert.equal(await missing("RESTORE TABLE d.a INTO d.c FROM"), "INSERT ON d.c");
	await server.prepare("GRANT SHOW TABLES ON d.* TO u");
	assert.equal(await missing("BACKUP DATABASE d TO"), "SELECT ON d.b");
	assert.equal(await missing("BACKUP EVERYTHING TO"), "SHOW TABLES ON INFORMATION_SCHEMA.*");
});

test("Caches and an allocator that are not there have nothing to do", async () => {
	const client = new TestClient();
	for (const what of ["PURGE", "ENABLE PROFILE", "DISABLE PROFILE", "FLUSH PROFILE"]) {
		assert.equal(await client.run(`SYSTEM JEMALLOC ${what}`), "");
	}
});
