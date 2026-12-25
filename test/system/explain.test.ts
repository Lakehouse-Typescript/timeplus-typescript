import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "./support.ts";

test("EXPLAIN ESTIMATE adds up what is read of each table, also as a table", async () => {
	const client = new TestClient();
	await client.run("CREATE STREAM t (a int32) ENGINE = MergeTree ORDER BY a", "INSERT INTO t SELECT number FROM numbers(20000)");
	const estimate = "EXPLAIN ESTIMATE SELECT * FROM t WHERE a < 9000 UNION ALL SELECT * FROM t";
	assert.equal(await client.run(estimate), "default\tt\t2\t40000\t4");
	assert.equal(await client.run(`SELECT rows + marks FROM (${estimate})`), "40004");
	assert.equal(await client.run("EXPLAIN ESTIMATE SELECT count() FROM t"), "");
});

test("EXPLAIN PIPELINE of an INSERT writes nothing", async () => {
	const client = new TestClient();
	const names = async (sql: string): Promise<string[]> => {
		const text = await client.run(`${sql} FORMAT TSVRaw`);
		return Array.from(text.matchAll(/n\d+\[label="(.*)"\];/g), (match) => match[1]!);
	};
	await client.run("CREATE STREAM t (a int32) ENGINE = MergeTree ORDER BY a");
	const chain = ["CountingTransform", "SquashingTransform", "ConvertingTransform", "MergeTreeSink", "EmptySink"];
	const transforms = ["ExpressionTransform", "ExpressionTransform", "MaterializingTransform"];
	assert.deepEqual(await names("EXPLAIN PIPELINE INSERT INTO t SELECT 1"), ["SourceFromSingleChunk", ...transforms, ...chain]);
	assert.equal(await client.run("SELECT count() FROM t"), "0");
});

test("EXPLAIN PIPELINE graph = 1 puts the processors of a step together", async () => {
	const query = "EXPLAIN PIPELINE graph = 1 SELECT number % 3 AS k FROM numbers_mt(9) ORDER BY k SETTINGS max_threads = 2 FORMAT TSVRaw";
	const lines = (await new TestClient().run(query)).split("\n");
	const boxes = lines.flatMap((line) => /label ="(.*)"/.exec(line)?.[1] ?? /label="(.*)"\];/.exec(line)?.[1] ?? []);
	assert.deepEqual(boxes.slice(0, 2), ["NumbersRange", "Expression"]);
	assert.equal(lines.filter((line) => line.includes(" -> ")).length, 5);
});

test("a column that two steps give twice after they became one is there once in the step above", async () => {
	const query = "EXPLAIN header = 1 SELECT number FROM (SELECT number FROM numbers(2) ORDER BY ignore(2)) WHERE ignore(2) FORMAT TSVRaw";
	const lines = (await new TestClient().run(query)).split("\n").map((line) => line.trim());
	assert.deepEqual(lines.slice(2, 9), [
		"Sorting (Sorting for ORDER BY)",
		"Header: ignore(2) uint8",
		"number uint64",
		"Filter (( + Before ORDER BY))",
		"Header: ignore(2) uint8",
		"number uint64",
		"ignore(2) uint8",
	]);
});

test("subqueries on the right of IN", async () => {
	const client = new TestClient();
	const steps = async (query: string): Promise<string[]> => {
		const text = await client.run(`EXPLAIN PIPELINE ${query} SETTINGS max_threads = 1 FORMAT TSVRaw`);
		return Array.from(text.matchAll(/\((.*)\)\n/g), (match) => match[1]!).filter(
			(name) => name !== "Expression" && name !== "ReadFromStorage",
		);
	};
	const numbers = ["CreatingSets", "Filter", "ReadFromSystemNumbers", "CreatingSet"];
	assert.deepEqual(await steps("SELECT number FROM numbers(3) WHERE number IN (SELECT 1)"), numbers);
	assert.deepEqual(await steps("SELECT number FROM numbers(3) WHERE number IN (SELECT 1) OR number + 1 IN (SELECT 1)"), numbers);
	// The index has filled the set before.
	await client.run("CREATE STREAM t (a int32) ENGINE = MergeTree ORDER BY a", "INSERT INTO t SELECT number FROM numbers(3)");
	assert.deepEqual(await steps("SELECT a FROM t WHERE a IN (SELECT 1)"), ["CreatingSets", "Filter", "ReadFromMergeTree"]);
	const swapped =
		"SELECT number IN (SELECT x FROM (SELECT 1 AS x, 2 AS y)), number IN (SELECT x FROM (SELECT 1 AS y, 2 AS x)) FROM numbers(3)";
	assert.equal(await client.run(swapped), "false\tfalse\ntrue\tfalse\nfalse\ttrue");
});
