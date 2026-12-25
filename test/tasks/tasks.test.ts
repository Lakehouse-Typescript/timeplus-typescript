import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalEngine } from "../../src/engine.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { checkpointText, insertCheckpoint, parseCheckpoint } from "../../src/tasks/checkpoint.ts";
import { nextRun } from "../../src/tasks/definition.ts";
import { startServer, type TestServer } from "../server/support.ts";

test("checkpoints", () => {
	const valueOf = (json: string) => parseCheckpoint(`{"v": ${json}}`).get("v");
	const texts: [json: string, text: string][] = [
		["1", "1"],
		["1.0", "1"],
		["1e3", "1000"],
		["1e-7", "0.0000001"],
		["-1.5e-7", "-0.00000015"],
		["1e15", "1e+15"],
		["1e-20", "1e-20"],
		["12345678901234567890", "12345678901234567890"],
		["true", "true"],
		['"it\'s"', "it's"],
		["[]", "[\n\n]"],
		["{}", "{\n}"],
		['[1,"a/b",null]', '[\n  1,\n  "a\\/b",\n  null\n]'],
		['{"z":1,"a":[1.5]}', '{\n  "a" : [\n    1.5\n  ],\n  "z" : 1\n}'],
	];
	for (const [json, text] of texts) assert.equal(valueOf(json), text);
	assert.throws(() => valueOf("null"), { codeName: "UNKNOWN_EXCEPTION" });
	assert.throws(() => parseCheckpoint("[]"), { codeName: "INCORRECT_DATA" });
	const checkpoint = new Map(Object.entries({ v: "a\nb\0", last: "10" }));
	assert.equal(checkpointText(checkpoint), '{"last":"10","v":"a\\nb\\u0000"}');
	assert.equal(insertCheckpoint(`x > \${last} and x < \${last} + \${n}`, checkpoint), `x > 10 and x < 10 + \${n}`);
});

test("times of runs", () => {
	const run = (value: number, unit: "millisecond" | "second" | "minute", now: number) => {
		return nextRun({ schedule: { value, unit }, timeout: { value: 1, unit: "hour" }, sql: "" }, now);
	};
	assert.equal(run(5, "second", 12_345), 15_000);
	assert.equal(run(5, "second", 15_000), 20_000);
	assert.equal(run(1, "minute", 59_999), 60_000);
	assert.equal(run(1500, "millisecond", 10), 1000);
	assert.equal(run(100, "millisecond", 10), 1000);
});

async function rowsOf(engine: LocalEngine, sql: string): Promise<unknown[][]> {
	const { rows } = await executeQuery(sql, new QueryContext(new Session(engine)));
	const result: unknown[][] = [];
	for await (const { columns, rows: count } of rows ?? []) {
		for (let i = 0; i < count; i++) result.push(columns.map((column) => column.get(i)));
	}
	return result;
}

test("tasks remember where they were, also after a restart", async () => {
	const files = new MemoryFiles();
	let engine = new LocalEngine({ files });
	await engine.start();
	const run = async (name: string) => (await rowsOf(engine, `SYSTEM EXECUTE TASK ${name}`))[0]!.slice(2);
	await rowsOf(engine, "CREATE STREAM target (v int64, s string)");
	await rowsOf(engine, `CREATE TASK counter SCHEDULE 1h CHECKPOINT '{"v": 5}' INTO target AS SELECT \${v} + 1 AS v, 'x' AS s, 1 AS other`);
	await assert.rejects(rowsOf(engine, "CREATE TASK counter SCHEDULE 1h AS SELECT 1"), { codeName: "RESOURCE_ALREADY_EXISTS" });
	await assert.rejects(rowsOf(engine, "CREATE TASK t SCHEDULE 1h INTO target AS SELECT [1] AS v"), { codeName: "BAD_ARGUMENTS" });
	await assert.rejects(rowsOf(engine, "CREATE TASK t SCHEDULE 1h INTO target AS SELECT 1 AS w"), { codeName: "INCORRECT_QUERY" });
	assert.deepEqual(await run("counter"), [[["v", "6"]], "OK"]);
	assert.deepEqual(await run("counter"), [[["v", "7"]], "OK"]);
	await engine.stop();

	// Limits for queries are not meant for the one that looks where the task was.
	engine = new LocalEngine({ files, settings: { max_columns_to_read: "1" } });
	await engine.start();
	assert.deepEqual(await run("counter"), [[["v", "8"]], "OK"]);
	engine.settings.reset("max_columns_to_read");
	const [[statement]] = (await rowsOf(engine, "SHOW CREATE TASK counter")) as [[string]];
	assert.match(
		statement,
		/^CREATE TASK default\.counter\nSCHEDULE 1h\nTIMEOUT 1h\nCHECKPOINT '\{"v": 5\}'\nINTO default\.target\nAS \n {2}SELECT/,
	);
	await rowsOf(engine, "SYSTEM PAUSE TASK counter");
	await assert.rejects(run("counter"), { codeName: "TASK_IS_DISABLED" });
	await rowsOf(engine, "SYSTEM RESUME TASK counter");
	assert.deepEqual(await run("counter"), [[["v", "6"]], "OK"]);
	await rowsOf(engine, "CREATE OR REPLACE TASK counter SCHEDULE 1h AS SELECT throw_if(1)");
	const [, result] = (await run("counter")) as [unknown, string];
	assert.match(result, /^FUNCTION_THROW_IF_VALUE_IS_NON_ZERO: DB::Exception: /);
	await rowsOf(engine, "DROP TASK counter");
	assert.deepEqual(await rowsOf(engine, "SHOW TASKS"), []);
	assert.deepEqual(files.list("tasks"), []);
	await engine.stop();
});

async function askServer({ http }: TestServer, path: string, init?: RequestInit): Promise<string> {
	const headers = { "x-timeplus-user": "proton", "x-timeplus-key": "proton@t+" };
	return (await fetch(`http://127.0.0.1:${http}/${path}`, { headers, ...init })).text();
}

test("a server with users runs tasks in time", async () => {
	const server = await startServer();
	const run = (body: string): Promise<string> => askServer(server, "", { method: "POST", body });
	assert.equal(await run("CREATE STREAM ticks (id int)"), "");
	assert.equal(await run("CREATE TASK tick SCHEDULE 1s INTO ticks AS SELECT 7 AS id"), "");
	assert.equal(await run("SELECT id FROM ticks LIMIT 1 SETTINGS max_execution_time = 10"), "7\n");
	await server.stop();
});

test("the REST API tells what tasks read and write", async () => {
	const server = await startServer();
	const ask = (path: string, init?: RequestInit): Promise<string> => askServer(server, path, init);
	for (const name of ["one", "two", "sums"]) await ask("", { method: "POST", body: `CREATE STREAM ${name} (id int)` });
	const query = "WITH x AS (SELECT id FROM table(one)) SELECT id FROM x JOIN table(two) AS y ON x.id = y.id";
	assert.equal(await ask("", { method: "POST", body: `CREATE TASK sum_up SCHEDULE 1h INTO sums AS ${query}` }), "");
	const { data } = JSON.parse(await ask("proton/v1/dependencies/default/sum_up")) as { data: { data_flow: Record<string, string>[] } };
	assert.deepEqual(
		data.data_flow.map((flow) => Object.values(flow).join(" ")),
		["default.sum_up Task default.sums Stream", "default.one Stream default.sum_up Task", "default.two Stream default.sum_up Task"],
	);
	await server.stop();
});
