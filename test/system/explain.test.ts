import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeUtf8 } from "../../src/common/bstr.ts";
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

test("each condition is once in the indexes, DISTINCT", async () => {
	const client = new TestClient();
	const lines = async (query: string, wanted: RegExp): Promise<string[]> => {
		const text = await client.run(`EXPLAIN ${query} FORMAT TSVRaw`);
		return Array.from(text.matchAll(wanted), (match) => match[1] ?? match[0]);
	};
	await client.run(
		"CREATE STREAM t (x int, y int, z int) ENGINE = MergeTree ORDER BY (x, y) PARTITION BY (y, bit_and(z, 3))",
		"INSERT INTO t SELECT number, number % 3, number FROM numbers(100)",
	);
	const indexes = /(?:Condition|Parts): (.*)/g;
	const where = "SELECT x FROM t WHERE bit_and(z, 3) != 1 AND y > 0";
	const partition = ["(y in [1, +inf))", "8/12", "and((y in [1, +inf)), (bit_and(z, 3) not in [1, 1]))", "6/8"];
	assert.deepEqual(await lines(`indexes = 1 ${where}`, indexes), [...partition, "(y in [1, +inf))", "6/6"]);
	assert.deepEqual(await lines(`indexes = 1 ${where} AND x > 5 SETTINGS query_plan_optimize_primary_key = 1`, indexes), [
		...partition,
		"and((x in [6, +inf)), (y in [1, +inf)))",
		"6/6",
	]);
	assert.deepEqual(await lines("optimize = 0, indexes = 1 SELECT x FROM t", indexes), ["true", "12/12", "true", "12/12", "true", "12/12"]);

	const names = /Distinct\w+/g;
	const settings = "SETTINGS max_threads = 1";
	assert.deepEqual(await lines(`PIPELINE SELECT DISTINCT y, 1 AS c FROM t ORDER BY c ${settings}`, names), [
		"DistinctTransform",
		"DistinctTransform",
	]);
	assert.deepEqual(await lines(`PIPELINE SELECT DISTINCT y, 1 AS c FROM t ORDER BY c, y ${settings}`, names), [
		"DistinctSortedStreamTransform",
		"DistinctTransform",
	]);
	assert.deepEqual(await lines("actions = 1 SELECT DISTINCT x, y, z, 1 AS c FROM t", /Columns: (.*)/g), ["1, z, y, x", "1, z, y, x"]);
});

test("EXPLAIN looks into the parts only if it tells about them", async () => {
	const client = new TestClient();
	await client.run(
		"CREATE STREAM t (a int32, b int32) ENGINE = MergeTree ORDER BY (a, b) PARTITION BY a",
		"INSERT INTO t VALUES (1, 1), (2, 1), (3, 3)",
	);
	const query = "SELECT a FROM t WHERE int_div(1, a - 1) = 1";
	const plan = "Expression ((Projection + Before ORDER BY))\n  Filter (WHERE)\n    ReadFromMergeTree (default.t)";
	assert.equal(await client.run(`EXPLAIN ${query} FORMAT TSVRaw`), plan);
	for (const options of ["indexes = 1", "actions = 1", "optimize = 0, indexes = 1"]) {
		assert.match(await client.run(`EXPLAIN ${options} ${query}`), /Division by zero/);
	}
	const key = async (sql: string): Promise<string | undefined> => {
		const text = await client.run(`EXPLAIN ${sql} FORMAT TSVRaw`);
		return Array.from(text.matchAll(/Condition: (.*)/g), (match) => match[1]!).at(-1);
	};
	assert.equal(await key("indexes = 1 SELECT a FROM t WHERE to_string(a - 1) = '1'"), "(to_string(minus(a), 1) in ['1', '1'])");
	const both = "and((a in [1, 1]), and((b in [2, 2]), (a in [1, 1])))";
	assert.equal(await key("indexes = 1, optimize = 0 SELECT a FROM t PREWHERE a = 1 WHERE b = 2"), both);
	const filtered = "SELECT a FROM t WHERE a > 2 SETTINGS additional_table_filters = {'t': 'b = 7'}";
	assert.equal(await key(`indexes = 1 ${filtered}`), "and((b in [7, 7]), (a in [3, +inf)))");
});

test("only dictionaries in memory are read by many threads", async () => {
	const client = new TestClient();
	const end = "PRIMARY KEY id SOURCE(TIMEPLUS(QUERY 'SELECT 1, \\'x\\''))";
	await client.run(
		`CREATE DICTIONARY kept (id uint64, v string) ${end} LAYOUT(FLAT()) LIFETIME(0)`,
		`CREATE DICTIONARY asked (id uint64, v string) ${end} LAYOUT(DIRECT())`,
	);
	const readers = async (name: string): Promise<string[]> => {
		const query = `SELECT number, v FROM numbers(3) AS n JOIN ${name} AS d ON number = id SETTINGS max_threads = 4`;
		return decodeUtf8(await client.run(`EXPLAIN PIPELINE ${query} FORMAT TSVRaw`))
			.split("\n")
			.slice(-3)
			.map((line) => line.trim());
	};
	assert.deepEqual(await readers("kept"), ["ExpressionTransform × 4", "(ReadFromStorage)", "DictionarySource × 4 0 → 1"]);
	assert.deepEqual(await readers("asked"), ["ExpressionTransform", "(ReadFromStorage)", "SourceFromQueryPipeline 0 → 1"]);
});
