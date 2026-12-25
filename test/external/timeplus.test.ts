import assert from "node:assert/strict";
import { test } from "node:test";
import { NativeRemotes } from "../../src/client/remotes.ts";
import { LocalEngine } from "../../src/engine.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import { marksOf, readMarks } from "../../src/server/wire/marks.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { startServer } from "../server/support.ts";

/** The rows of a query as text. */
async function ask(engine: LocalEngine, sql: string): Promise<string[]> {
	const { rows } = await executeQuery(sql, new QueryContext(new Session(engine)));
	const lines: string[] = [];
	for await (const { columns, rows: count } of rows ?? []) {
		for (let i = 0; i < count; i++) lines.push(columns.map((column) => String(column.get(i))).join(" "));
	}
	return lines;
}

/** Asks until the answer has so many rows. */
async function wait(engine: LocalEngine, sql: string, count: number): Promise<string[]> {
	for (let i = 0; i < 100; i++) {
		const lines = await ask(engine, sql);
		if (lines.length >= count) return lines;
		await new Promise((done) => setTimeout(done, 100));
	}
	assert.fail(`too few rows of ${sql}`);
}

test("marks of blocks", () => {
	assert.deepEqual(marksOf({ sequence: 7 }), [32n, 0n, 7n]);
	assert.deepEqual(marksOf({ watermark: 5n, appendTime: 9, sequence: 7 }), [33n, 5n, 7n]);
	assert.deepEqual(marksOf(), [0n, 0n, 0n]);
	for (const context of [{ sequence: 7 }, { watermark: 5n }, { appendTime: 9 }, {}]) assert.deepEqual(readMarks(marksOf(context)), context);
});

test("a stream on another server", async () => {
	const server = await startServer();
	const files = new MemoryFiles();
	const start = async (): Promise<LocalEngine> => {
		const engine = new LocalEngine({ files, remotes: new NativeRemotes() });
		await engine.start();
		return engine;
	};
	let engine = await start();
	const there = `remote('127.0.0.1:${server.tcp}', default.numbers, 'proton', 'proton@t+')`;
	const settings = `type='timeplus', hosts='127.0.0.1:${server.tcp}', user='proton', password='proton@t+'`;
	const other = server.server.engine;
	try {
		await ask(other, "CREATE STREAM numbers (id int32, half float64 DEFAULT id / 2) SETTINGS shards=2");
		await assert.rejects(ask(engine, `CREATE EXTERNAL STREAM n SETTINGS ${settings}`), { codeName: "INVALID_SETTING_VALUE" });
		await assert.rejects(ask(engine, `CREATE EXTERNAL STREAM n SETTINGS ${settings}, stream='nope'`), {
			codeName: "NO_REMOTE_SHARD_AVAILABLE",
		});
		await ask(engine, `CREATE EXTERNAL STREAM n SETTINGS ${settings}, stream='numbers'`);
		assert.deepEqual(
			(await ask(engine, "DESCRIBE n")).map((line) => line.trimEnd()),
			["id int32", "half float64 DEFAULT id / 2", "_tp_time datetime64(3, 'UTC') DEFAULT now64(3, 'UTC')", "_tp_sn int64"],
		);
		await ask(engine, "CREATE STREAM kept (id int32, half float64)");
		await ask(engine, "CREATE MATERIALIZED VIEW copy INTO kept AS SELECT id, half FROM n SETTINGS seek_to='earliest'");
		for (const id of [1, 2, 3, 4]) await ask(engine, `INSERT INTO n (id) VALUES (${id})`);
		assert.deepEqual((await ask(engine, "SELECT id, half FROM n LIMIT 4 SETTINGS seek_to='earliest'")).sort(), [
			"1 0.5",
			"2 1",
			"3 1.5",
			"4 2",
		]);
		await wait(other, "SELECT id FROM table(numbers)", 4);
		assert.deepEqual(await ask(engine, "SELECT count(), sum(id) FROM table(n)"), ["4 10"]);
		assert.deepEqual(await ask(engine, `SELECT count() FROM ${there}`), ["4"]);
		assert.deepEqual(await wait(engine, "SELECT id FROM table(kept) ORDER BY id", 4), ["1", "2", "3", "4"]);
		await ask(engine, "SYSTEM PAUSE MATERIALIZED VIEW copy");
		await ask(engine, "INSERT INTO n (id) VALUES (5)");
		await ask(engine, "SYSTEM RESUME MATERIALIZED VIEW copy");
		assert.deepEqual(await wait(engine, "SELECT id FROM table(kept) ORDER BY id", 5), ["1", "2", "3", "4", "5"]);
		await ask(engine, "DROP VIEW copy");
		await engine.stop();
	} finally {
		await server.stop();
	}

	// The columns are known without the other server.
	engine = await start();
	assert.equal((await ask(engine, "DESCRIBE n")).length, 4);
	await assert.rejects(ask(engine, "SELECT * FROM table(n)"), { codeName: "ALL_CONNECTION_TRIES_FAILED" });
	await ask(engine, "DROP STREAM n");
	assert.deepEqual(files.list("cache/external_streams"), []);
	await engine.stop();
});
