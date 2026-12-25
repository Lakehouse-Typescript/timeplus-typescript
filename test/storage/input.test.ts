import assert from "node:assert/strict";
import { test } from "node:test";
import { stringToBytes } from "../../src/common/bstr.ts";
import { LocalEngine } from "../../src/engine.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";

/** Runs a statement, with what follows its first line as the data of an `INSERT`. */
async function run(session: Session, sql: string, data?: string): Promise<unknown[][]> {
	const { rows, insert } = await executeQuery(sql, new QueryContext(session));
	if (insert) {
		if (data !== undefined) await insert.read(insert.format, [stringToBytes(data)]);
		await insert.finish();
	}
	const result: unknown[][] = [];
	for await (const { columns, rows: count } of rows ?? []) {
		for (let i = 0; i < count; i++) result.push(columns.map((column) => column.get(i)));
	}
	return result;
}

test("input() gives the data of an INSERT to its query", async () => {
	const engine = new LocalEngine();
	await engine.start();
	const session = new Session(engine);
	await run(session, "CREATE STREAM t (a string, b int32, c string DEFAULT 'd') ENGINE = Memory");
	const filter = "SELECT lower(x), y * 2 FROM input('x string, y int32') WHERE y > 1";
	await run(session, `INSERT INTO t (a, b) ${filter} FORMAT CSV`, '"A",1\n"B",2\n"C",3\n');
	const groups = "SELECT y, count(), max(x) FROM input('x string, y int32') GROUP BY y ORDER BY y";
	await run(session, `INSERT INTO t ${groups} FORMAT JSONEachRow`, '{"x":"q","y":5}{"y":5,"x":"z"}{"x":"r"}');
	assert.deepEqual(await run(session, "SELECT * FROM t ORDER BY b, a"), [
		["0", 1, "r"],
		["5", 2, "z"],
		["b", 4, "d"],
		["c", 6, "d"],
	]);
	const twice = "SELECT x FROM input('x string') AS l JOIN input('x string') AS r ON l.x = r.x";
	await assert.rejects(run(session, `INSERT INTO t (a) ${twice} FORMAT CSV`, "1"), { codeName: "INVALID_USAGE_OF_INPUT" });
	await assert.rejects(run(session, "SELECT * FROM input('x int32')"), { codeName: "INVALID_USAGE_OF_INPUT" });
	await engine.stop();
});

test("a result has no columns without values", async () => {
	const engine = new LocalEngine();
	const session = new Session(engine);
	for (const sql of [
		"SELECT array_join([])",
		"SELECT * FROM generate_random('a nothing')",
		"SELECT any(x) FROM (SELECT array_join([]) AS x)",
	]) {
		await assert.rejects(run(session, sql), { codeName: "ILLEGAL_TYPE_OF_ARGUMENT", message: "Cannot create column of type nothing" });
	}
	assert.deepEqual(await run(session, "SELECT NULL, []"), [[null, []]]);
});
