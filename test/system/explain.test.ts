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
