import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Batches, Throttle } from "../../src/alerts/gates.ts";
import { LocalEngine } from "../../src/engine.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import { Chunk } from "../../src/processors/chunk.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { types } from "../../src/types/index.ts";

const chunkOf = (...values: bigint[]): Chunk => new Chunk([types.int64.columnOf(values)], values.length);
const valuesOf = (chunk: Chunk | undefined) => chunk && Array.from({ length: chunk.rows }, (_, i) => Number(chunk.columns[0]!.get(i)));

test("rows wait until there are enough or until some time has gone by", () => {
	const batches = new Batches(3, 1000, 0);
	const pass = (now: number, ...values: bigint[]) => valuesOf(batches.pass(values.length > 0 ? chunkOf(...values) : undefined, now));
	assert.equal(pass(100, 1n), undefined);
	assert.equal(pass(200, 2n), undefined);
	assert.deepEqual(pass(300, 3n), [1, 2, 3]);
	assert.deepEqual(pass(400, 4n, 5n, 6n, 7n), [4, 5, 6, 7]);
	assert.equal(pass(1300, 8n), undefined);
	assert.deepEqual(pass(1400), [8]);
	// The time starts again although nothing was there to be let through.
	assert.equal(pass(2400), undefined);
	assert.equal(pass(3300, 9n), undefined);
	assert.deepEqual(pass(3400, 10n), [9, 10]);
	assert.equal(pass(3500, 11n), undefined);
	assert.deepEqual(valuesOf(batches.rest()), [11]);
	assert.equal(batches.rest(), undefined);
});

test("only some calls in a time", () => {
	const throttle = new Throttle(2, 1000, 0);
	assert.deepEqual(
		[100, 200, 300, 999, 1000, 1100, 1200, 2000, 2001].map((now) => throttle.mayPass(now)),
		[true, true, false, false, true, true, false, true, true],
	);
	assert.equal(new Throttle(0, 1000, 0).mayPass(10), false);
});

async function rowsOf(engine: LocalEngine, sql: string): Promise<unknown[][]> {
	const { rows, insert } = await executeQuery(sql, new QueryContext(new Session(engine)));
	await insert?.finish();
	const result: unknown[][] = [];
	for await (const { columns, rows: count } of rows ?? []) {
		for (let i = 0; i < count; i++) result.push(columns.map((column) => column.get(i)));
	}
	return result;
}

/** An engine that collects what functions write to the console. */
async function startEngine(files: MemoryFiles, settings: Record<string, string> = {}) {
	const calls: string[] = [];
	const engine = new LocalEngine({
		files,
		settings,
		log: (_, source, message) => {
			if (source.startsWith("JavaScriptUDF")) calls.push(message.trim());
		},
	});
	await engine.start();
	const until = async (isDone: () => boolean): Promise<void> => {
		for (let i = 0; i < 500 && !isDone(); i++) await sleep(10);
	};
	const factsOf = (name: string) => engine.alerts.factsOf({ database: "default", name })!;
	return {
		engine,
		run: (sql: string) => rowsOf(engine, sql),
		factsOf,
		until,
		isReady: (name: string) => until(() => factsOf(name).status === "normal"),
		nextCalls: async () => {
			await until(() => calls.length > 0);
			return calls.splice(0);
		},
	};
}

test("alerts call a function with new rows, also after a restart", async () => {
	const files = new MemoryFiles();
	let { engine, run, isReady, nextCalls } = await startEngine(files);
	const source = "function tell(v, s, more) { console.log(JSON.stringify([v, s, more])); }";
	await run(`CREATE FUNCTION tell(v float64, s string, more string) RETURNS string LANGUAGE JAVASCRIPT AS $$${source}$$`);
	await run("CREATE STREAM readings (v int64, s string)");
	await run("INSERT INTO readings (v, s) VALUES (1, 'before')");
	await run("CREATE ALERT high CALL tell AS SELECT s, v, v + 1 AS w FROM readings WHERE v > 5");
	await isReady("high");
	await run("INSERT INTO readings (v, s) VALUES (3, 'a'), (6, 'b'), (7, 'c')");
	assert.deepEqual(await nextCalls(), ['[[6,7],["b","c"],["",""]]']);
	await assert.rejects(run("DROP STREAM readings"), { codeName: "HAVE_DEPENDENT_OBJECTS" });
	await assert.rejects(run("CREATE STREAM high (v int)"), { codeName: "STREAM_ALREADY_EXISTS" });
	await engine.stop();

	// Limits for queries are not meant for alerts.
	({ engine, run, isReady, nextCalls } = await startEngine(files, { max_columns_to_read: "1", max_rows_to_read: "1" }));
	await run("INSERT INTO readings (v, s) VALUES (8, 'd')");
	assert.deepEqual(await nextCalls(), ['[[8],["d"],[""]]']);
	for (const name of ["max_columns_to_read", "max_rows_to_read"]) engine.settings.reset(name);
	const [[statement]] = (await run("SHOW CREATE ALERT high")) as [[string]];
	assert.equal(statement, "CREATE ALERT default.high\nCALL tell\nAS SELECT\n  s, v, v + 1 AS w\nFROM\n  default.readings\nWHERE\n  v > 5");
	await run("CREATE OR REPLACE ALERT high BATCH 2 EVENTS WITH TIMEOUT 1h CALL tell AS SELECT v FROM readings");
	await isReady("high");
	await run("INSERT INTO readings (v, s) VALUES (9, 'e')");
	await run("INSERT INTO readings (v, s) VALUES (10, 'f')");
	assert.deepEqual(await nextCalls(), ['[[9,10],["",""],["",""]]']);
	await run("DROP ALERT high");
	assert.deepEqual(await run("SHOW ALERTS"), []);
	assert.deepEqual(files.list("alerts"), []);
	await run("DROP STREAM readings");
	await engine.stop();
});

test("an alert tries again after an error", async () => {
	const { engine, run, factsOf, isReady, nextCalls, until } = await startEngine(new MemoryFiles());
	await run("CREATE FUNCTION tell(v int32) RETURNS string LANGUAGE JAVASCRIPT AS $$function tell(v) { console.log(JSON.stringify(v)); }$$");
	await run("CREATE STREAM readings (v int64)");
	await run("CREATE ALERT quotient CALL tell AS SELECT int_div(6, v - 1) AS v FROM readings");
	await run("CREATE ALERT other CALL tell AS SELECT v AS w FROM readings");
	await isReady("quotient");
	await run("INSERT INTO readings (v) VALUES (2)");
	assert.deepEqual(await nextCalls(), ["[6]"]);
	await run("INSERT INTO readings (v) VALUES (1)");
	await until(() => factsOf("quotient").errors > 0);
	const { error, positions } = factsOf("quotient");
	assert.match(error!.message, /^Division by zero.*: Failed to execute query pipeline$/s);
	assert.deepEqual([...positions], [[0, 1]]);
	const message = "No matching columns found between select outputs and udf 'tell' arguments, select output: [w], udf arguments: [v]";
	assert.equal(factsOf("other").error!.message, `${message}: Failed to build query pipeline`);
	await engine.stop();
	assert.equal(factsOf("other").status, "stopped");
});

test("statements that make no alert", async () => {
	const { engine, run } = await startEngine(new MemoryFiles());
	await run("CREATE FUNCTION tell(v int32) RETURNS string LANGUAGE JAVASCRIPT AS $$function tell(v) { return v; }$$");
	await run("CREATE STREAM readings (v int64)");
	const cases: [sql: string, error: string, message?: string][] = [
		["CALL nope AS SELECT v FROM readings", "UNKNOWN_FUNCTION", "UDF nope was not found"],
		["CALL tell AS SELECT 1", "INCORRECT_QUERY", "Alert query must select from a stream"],
		["CALL tell AS SELECT v FROM readings, readings AS b", "INCORRECT_QUERY", "Alert query must select from 1 stream, but got 2"],
		["CALL tell AS SELECT v FROM readings SETTINGS query_mode = 'table'", "INCORRECT_QUERY", "Alert query must be streaming query"],
		["CALL tell AS SELECT v FROM nope", "UNKNOWN_STREAM"],
		["BATCH 1 EVENTS WITH TIMEOUT 1d CALL tell AS SELECT v FROM readings", "BAD_ARGUMENTS"],
	];
	for (const [sql, codeName, message] of cases) {
		await assert.rejects(run(`CREATE ALERT a ${sql}`), { codeName, ...(message && { message }) });
	}
	await assert.rejects(run("DROP ALERT a"), { codeName: "RESOURCE_NOT_FOUND" });
	await run("DROP ALERT IF EXISTS a");
	assert.deepEqual(await run("SHOW ALERTS"), []);
	await engine.stop();
});
