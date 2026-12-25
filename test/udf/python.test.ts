import assert from "node:assert/strict";
import { test } from "node:test";
import { programPath } from "../../src/storage/node-scripts.ts";
import { packFrame, unpackFrame } from "../../src/udf/python/frames.ts";
import { TestClient } from "../system/support.ts";

const python = programPath("python3");
const options = python ? {} : { skip: "there is no Python" };
const start = (): TestClient => new TestClient({ userFunctions: { python: () => python } });

const made = (kind: string, head: string, result: string, source: string): string =>
	`CREATE OR REPLACE ${kind} ${head} RETURNS ${result} LANGUAGE PYTHON AS $$\n${source}\n$$`;

test("messages keep arrays of all types", () => {
	const message = {
		a: Uint8Array.of(1, 2, 3),
		b: [{ c: BigInt64Array.of(-5n) }, null, "é"],
		d: Float32Array.of(1.5),
		e: new Uint32Array(),
	};
	const frame = packFrame(message);
	const [json, memory] = new Uint32Array(frame.slice(0, 8).buffer);
	const back = unpackFrame(frame.subarray(8, 8 + json!), frame.slice(8 + json!));
	assert.equal(frame.length, 8 + json! + memory!);
	assert.deepEqual(back, message);
});

test("without Python there are no such functions", async () => {
	const sql = made("FUNCTION", "f(x int8)", "int8", "def f(xs): return xs");
	assert.match(await new TestClient().run(sql), /^Code: 2004\. .*Embedded Python interpreter is not initialized/);
});

test("a function gets lists, and gives one", options, async () => {
	const client = start();
	const shown = made(
		"FUNCTION",
		"shown(a int64, b array(nullable(string)), c datetime('Asia/Tokyo'))",
		"string",
		"def shown(*lists):\n    return [repr(one) for one in zip(*lists)]",
	);
	assert.equal(await client.run(shown), "");
	assert.equal(
		await client.run("SELECT shown(-5::int64, ['x', null], to_datetime(1000000000, 'Asia/Tokyo')) FORMAT TSVRaw"),
		"(-5, [b'x', None], datetime.datetime(2001, 9, 9, 10, 46, 40, tzinfo=datetime.timezone(datetime.timedelta(seconds=32400), 'Asia/Tokyo')))",
	);
	const half = made("FUNCTION", "half(x int64)", "int64", "def half(xs):\n    return [x / 2 for x in xs]");
	assert.match(
		await client.run(half, "SELECT half(3::int64)"),
		/^Code: 2533\. .*Failed to convert Python object to long 1\.5: 'float' object cannot/s,
	);
	const fails = made(
		"FUNCTION",
		"fails(x int64)",
		"int64",
		"def deep(x):\n    return 1 // x\ndef fails(xs):\n    return [deep(x) for x in xs]",
	);
	assert.match(
		await client.run(fails, "SELECT fails(0::int64)"),
		/^Code: 2624\. .*by zero: \nFile "", line 5, in fails\nFile "", line 3, in deep\n/s,
	);
});

test("a hook runs once before everything else", options, async () => {
	const client = start();
	const source = "seen = []\ndef begin(text):\n    seen.append(text)\ndef hooked(xs):\n    return [seen[0] + str(len(seen))] * len(xs)";
	const sql = `${made("FUNCTION", "hooked(x int8)", "string", source)} SETTINGS init_function_name = 'begin', init_function_parameters = 'p'`;
	assert.equal(await client.run(sql, "SELECT hooked(number::int8) FROM numbers(2) SETTINGS max_block_size = 1"), "p1\np1");
});

test("aggregate functions keep a state for each group", options, async () => {
	const client = start();
	const source = `class collected:
    def __init__(self):
        self.log = 'i'
    def process(self, xs):
        self.log += repr(xs)
    def finalize(self):
        return self.log
    def merge(self, other):
        self.log += '+' + other.log`;
	assert.equal(await client.run(made("AGGREGATE FUNCTION", "collected(x int32)", "string", source)), "");
	const sql = "SELECT number % 2 AS k, collected(number::int32) FROM numbers(3) GROUP BY k ORDER BY k SETTINGS max_threads = 1";
	assert.equal(await client.run(sql), "0\ti[0, 2][]\n1\ti[1]");
	assert.equal(
		await client.run("SELECT collected_merge(s) FROM (SELECT collected_state(number::int32) AS s FROM numbers(2))"),
		"i+i[0, 1]",
	);
});

test("the process ends with the query that was stopped", options, async () => {
	const client = start();
	await client.run(made("FUNCTION", "forever(x int8)", "int8", "def forever(xs):\n    while True: pass"));
	const result = await client.run("SELECT forever(number::int8) FROM numbers(1) SETTINGS max_execution_time = 1");
	assert.match(result, /^Code: 159\./);
	assert.equal(await client.run(made("FUNCTION", "same(x int8)", "int8", "def same(xs):\n    return xs"), "SELECT same(5)"), "5");
});
