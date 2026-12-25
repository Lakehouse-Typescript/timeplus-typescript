import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./support.ts";

// All expected values come from Proton 3.0.33.

test("order of groups", async () => {
	assert.equal(
		await run("SELECT number * 7919 % 13 AS k, count() FROM numbers(40) GROUP BY k"),
		"0\t4\n1\t3\n2\t3\n3\t3\n4\t3\n5\t3\n6\t3\n7\t3\n8\t3\n9\t3\n10\t3\n11\t3\n12\t3",
	);
	assert.equal(
		await run("SELECT to_string(number * 7919 % 7) AS k, sum(number) FROM numbers(40) GROUP BY k"),
		"0\t105\n1\t129\n2\t111\n3\t95\n4\t117\n5\t100\n6\t123",
	);
	assert.equal(
		await run("SELECT to_string(number % 5) || 'aaaaaaaaaaaaaaaaaaaaaaaaa' AS k, max(number) FROM numbers(40) GROUP BY k"),
		[
			"0aaaaaaaaaaaaaaaaaaaaaaaaa\t35",
			"4aaaaaaaaaaaaaaaaaaaaaaaaa\t39",
			"3aaaaaaaaaaaaaaaaaaaaaaaaa\t38",
			"2aaaaaaaaaaaaaaaaaaaaaaaaa\t37",
			"1aaaaaaaaaaaaaaaaaaaaaaaaa\t36",
		].join("\n"),
	);
	assert.equal(
		await run("SELECT number % 3 AS a, to_string(number % 2) AS b, count() FROM numbers(40) GROUP BY a, b"),
		"0\t0\t7\n1\t0\t6\n2\t0\t7\n0\t1\t7\n1\t1\t7\n2\t1\t6",
	);
	assert.equal(
		await run("SELECT (number % 4)::uint32 AS a, (number % 2)::int64 AS b, count() FROM numbers(40) GROUP BY a, b"),
		"0\t0\t10\n2\t0\t10\n3\t1\t10\n1\t1\t10",
	);
	assert.equal(await run("SELECT [number % 3] AS a, count() FROM numbers(40) GROUP BY a"), "[2]\t13\n[1]\t13\n[0]\t14");
	assert.equal(await run("SELECT to_float64(number % 3) / 0 AS a, count() FROM numbers(40) GROUP BY a"), "inf\t26\nnan\t14");
	assert.equal(
		await run("SELECT number AS k FROM numbers(12) GROUP BY k", { max_block_size: "3" }),
		"9\n8\n11\n10\n5\n1\n6\n7\n0\n4\n3\n2",
	);
});

test("null as a key", async () => {
	assert.equal(
		await run("SELECT if(number % 3 = 0, null, to_string(number % 5)) AS k, count() FROM numbers(30) GROUP BY k", { max_block_size: "4" }),
		"\\N\t10\n2\t4\n3\t4\n4\t4\n0\t4\n1\t4",
	);
	assert.equal(
		await run(
			"SELECT if(number % 7 = 1, null, 'aaaaaaaaaaaaaaaaaaaaaaaaaa' || to_string(number % 3))::low_cardinality(nullable(string)) AS k, count() FROM numbers(30) GROUP BY k",
			{ max_block_size: "4" },
		),
		["\\N\t5", "aaaaaaaaaaaaaaaaaaaaaaaaaa0\t9", "aaaaaaaaaaaaaaaaaaaaaaaaaa1\t8", "aaaaaaaaaaaaaaaaaaaaaaaaaa2\t8"].join("\n"),
	);
	assert.equal(
		await run("SELECT if(number % 3 = 0, null, number % 4) AS a, if(number % 2 = 0, null, 1) AS b, count() FROM numbers(30) GROUP BY a, b"),
		"0\t\\N\t5\n1\t1\t6\n2\t\\N\t5\n\\N\t1\t5\n3\t1\t4\n\\N\t\\N\t5",
	);
	assert.equal(await run("SELECT null AS a, count() FROM numbers(3) GROUP BY a"), "\\N\t3");
});

test("totals, rollup and cube", async () => {
	assert.equal(await run("SELECT number % 2 AS a, sum(number) FROM numbers(5) GROUP BY a WITH TOTALS"), "0\t6\n1\t4\n\n0\t10");
	assert.equal(
		await run("SELECT number % 2 AS a, number % 3 AS b, count() FROM numbers(12) GROUP BY a, b WITH ROLLUP"),
		"0\t0\t2\n1\t0\t2\n0\t1\t2\n1\t1\t2\n0\t2\t2\n1\t2\t2\n0\t0\t6\n1\t0\t6\n0\t0\t12",
	);
	assert.equal(
		await run("SELECT number % 2 AS a, number % 3 AS b, count() FROM numbers(12) GROUP BY a, b WITH CUBE"),
		[
			"0\t0\t2",
			"1\t0\t2",
			"0\t1\t2",
			"1\t1\t2",
			"0\t2\t2",
			"1\t2\t2",
			"0\t0\t6",
			"1\t0\t6",
			"0\t0\t4",
			"0\t1\t4",
			"0\t2\t4",
			"0\t0\t12",
		].join("\n"),
	);
	assert.equal(await run("SELECT number % 2 AS a, count() AS c FROM numbers(5) GROUP BY a WITH TOTALS HAVING c > 2"), "0\t3\n\n0\t3");
	assert.equal(
		await run("SELECT number % 2 AS a, count() AS c FROM numbers(5) GROUP BY a WITH TOTALS HAVING c > 2", { totals_mode: "before_having" }),
		"0\t3\n\n0\t5",
	);
});

test("grouping sets take turns", async () => {
	assert.equal(
		await run("SELECT number % 2 AS a, number % 3 AS b, count() FROM numbers(12) GROUP BY GROUPING SETS ((a), (b), ())"),
		"0\t0\t6\n1\t0\t6\n0\t0\t4\n0\t1\t4\n0\t2\t4\n0\t0\t12",
	);
	assert.equal(
		await run("SELECT number AS a, number % 6 AS b, count() FROM numbers(10) GROUP BY GROUPING SETS ((a), (b), ())", {
			max_block_size: "3",
		}),
		[
			"9\t0\t1",
			"8\t0\t1",
			"5\t0\t1",
			"1\t0\t1",
			"6\t0\t1",
			"7\t0\t1",
			"0\t4\t1",
			"0\t5\t1",
			"0\t0\t10",
			"0\t0\t1",
			"4\t0\t1",
			"3\t0\t1",
			"2\t0\t1",
			"0\t0\t2",
			"0\t1\t2",
			"0\t2\t2",
			"0\t3\t2",
		].join("\n"),
	);
	assert.equal(
		await run("SELECT number AS a, number % 6 AS b, grouping(a, b) FROM numbers(10) GROUP BY GROUPING SETS ((a), (b))", {
			max_block_size: "3",
		}),
		[
			"0\t4\t2",
			"0\t5\t2",
			"0\t0\t2",
			"0\t1\t2",
			"0\t2\t2",
			"0\t3\t2",
			"9\t0\t1",
			"8\t0\t1",
			"5\t0\t1",
			"1\t0\t1",
			"6\t0\t1",
			"7\t0\t1",
			"0\t0\t1",
			"4\t0\t1",
			"3\t0\t1",
			"2\t0\t1",
		].join("\n"),
	);
});

test("an aggregate function that nobody asks for makes no groups", async () => {
	const sets = "FROM numbers(0) GROUP BY GROUPING SETS ((number), ())";
	assert.equal(await run(`SELECT number, count() ${sets}`), "0\t0");
	assert.equal(await run(`SELECT number FROM (SELECT number, count() ${sets})`), "");
});

test("keys of one byte", async () => {
	assert.equal(
		await run("SELECT (number % 4)::uint8 AS k, any(number), any_last(number), any(to_string(number)) FROM numbers(23) GROUP BY k"),
		"0\t0\t20\t0\n1\t1\t21\t1\n2\t2\t22\t2\n3\t3\t19\t3",
	);
	assert.equal(
		await run(
			"SELECT (number % 3)::uint8 AS k, any(number), any_last(number), delta_sum((number * 7 % 5)::uint8) FROM numbers(23) GROUP BY k",
		),
		"0\t0\t21\t5\n1\t4\t22\t5\n2\t8\t20\t4",
	);
	assert.equal(
		await run(
			"SELECT (number % 3)::uint16 AS k, any(number), any_last(number), delta_sum((number * 7 % 5)::uint8) FROM numbers(23) GROUP BY k",
		),
		"0\t0\t21\t6\n1\t1\t22\t6\n2\t2\t20\t4",
	);
});

test("a key that tells whether a value with a dictionary is in a set", async () => {
	const from = "FROM (SELECT to_string(number)::low_cardinality(string) AS w, number FROM numbers(3)) GROUP BY number, w IN '1'";
	assert.equal(await run(`SELECT number, w IN '1' ${from}`), "0\tfalse\n2\tfalse\n1\ttrue");
	assert.equal(await run(`SELECT number, NOT (w IN '1') ${from}`), "0\ttrue\n2\ttrue\n1\tfalse");
});

test("limits of groups", async () => {
	assert.equal(
		await run("SELECT number AS k FROM numbers(10) GROUP BY k", { max_rows_to_group_by: "3" }),
		"Code: 158. DB::Exception: Limit for rows to GROUP BY exceeded: has 10 rows, maximum: 3: While executing AggregatingTransform. (TOO_MANY_ROWS)",
	);
	assert.equal(
		await run("SELECT number % 5 AS k, count() FROM numbers(20) GROUP BY k", {
			max_rows_to_group_by: "3",
			group_by_overflow_mode: "any",
			max_block_size: "2",
		}),
		"3\t4\n0\t4\n1\t4\n2\t4",
	);
	assert.equal(
		await run("SELECT number % 5 AS k, count() FROM numbers(20) GROUP BY k WITH TOTALS", {
			max_rows_to_group_by: "3",
			group_by_overflow_mode: "any",
			max_block_size: "2",
			totals_mode: "after_having_inclusive",
		}),
		"3\t4\n0\t4\n1\t4\n2\t4\n\n0\t20",
	);
	assert.equal(
		await run("SELECT number % 5 AS k, count() FROM numbers(20) GROUP BY k", {
			max_rows_to_group_by: "3",
			group_by_overflow_mode: "break",
			max_block_size: "2",
		}),
		"3\t1\n0\t1\n1\t1\n2\t1",
	);
});

test("without rows or keys", async () => {
	assert.equal(await run("SELECT count(), sum(number), max(number) FROM numbers(0)"), "0\t0\t0");
	assert.equal(await run("SELECT count() FROM numbers(0) GROUP BY number"), "");
	assert.equal(await run("SELECT count() FROM numbers(0)", { empty_result_for_aggregation_by_empty_set: "1" }), "");
	assert.equal(await run("SELECT 1 FROM numbers(3) WHERE number > 5 GROUP BY 1"), "");
	// A block without rows makes a group if the key is constant.
	const constantKey = "SELECT 1 FROM (SELECT range(number) AS a FROM numbers(1)) ARRAY JOIN a GROUP BY 1";
	assert.equal(await run(constantKey), "1");
	assert.equal(await run(constantKey, { optimize_group_by_constant_keys: "0" }), "");
	assert.equal(await run("SELECT 1 FROM numbers(3) GROUP BY GROUPING SETS (())"), "");
	assert.equal(await run("SELECT count() FROM numbers(3) GROUP BY GROUPING SETS (())"), "3");
});

test("states and their results", async () => {
	assert.equal(
		await run("SELECT finalize_aggregation(s) FROM (SELECT number % 3 AS k, sum_state(number) AS s FROM numbers(10) GROUP BY k)"),
		"18\n12\n15",
	);
	assert.equal(await run("SELECT sum_merge(s) FROM (SELECT number % 3 AS k, sum_state(number) AS s FROM numbers(10) GROUP BY k)"), "45");
});

test("rows that are split by the keys before", async () => {
	assert.equal(await run("SELECT number % 2 AS k, count() AS c FROM numbers(7) SHUFFLE BY k GROUP BY k ORDER BY k"), "0\t4\n1\t3");
	assert.equal(
		await run("WITH t AS (SELECT number % 2 AS k FROM numbers(7)) SELECT k, count() FROM t SHUFFLE BY k GROUP BY k"),
		"0\t4\n1\t3",
	);
	assert.equal(
		await run("SELECT id, number, lag(number) FROM (SELECT number % 3 AS id, number FROM numbers(7)) PARTITION BY id"),
		"0\t0\t0\n0\t3\t0\n0\t6\t3\n1\t1\t0\n1\t4\t1\n2\t2\t0\n2\t5\t2",
	);
});

test("a constant key that a function takes too", async () => {
	assert.equal(
		await run("SELECT array_join([1, 2]), grouping([1, 2]), length([1, 2]) GROUP BY GROUPING SETS ((0), ([1, 2]))"),
		"1\t0\t2\n2\t0\t2",
	);
});

test("min and max of nothing but null", async () => {
	const error = "Illegal type nothing of argument of aggregate function min because the values of that data type are not comparable";
	assert.equal(await run("SELECT min(null) FROM numbers(2)"), "\\N");
	assert.equal(await run("SELECT min_or_null(null) FROM numbers(2)"), `Code: 43. DB::Exception: ${error}. (ILLEGAL_TYPE_OF_ARGUMENT)`);
	assert.equal(await run("SELECT any_or_null(null) FROM numbers(2)"), "\\N");
});

test("constant keys make a group of a chunk without rows", async () => {
	const nothing = "(SELECT array_join(range(0)) AS x FROM numbers(1))";
	const keys = "greatest(null, x)";
	assert.equal(await run(`SELECT ${keys} AS k, count(), sum(x) FROM ${nothing} GROUP BY k`), "\\N\t0\t0");
	assert.equal(await run(`SELECT ${keys} AS k, -1 AS b, count() FROM ${nothing} GROUP BY k, b WITH ROLLUP`), "\\N\t-1\t0\n\\N\t-1\t0");
	assert.equal(await run(`SELECT ${keys} AS k, x, count() FROM ${nothing} GROUP BY GROUPING SETS ((k), (x), ())`), "\\N\t0\t0\n\\N\t0\t0");
	assert.equal(await run(`SELECT ${keys} AS k, count() FROM ${nothing} GROUP BY k`, { optimize_group_by_constant_keys: "0" }), "");
	assert.equal(await run(`SELECT DISTINCT ${keys} FROM ${nothing}`), "\\N");
	assert.equal(await run(`SELECT DISTINCT ${keys} FROM ${nothing} WHERE x = 1`), "");
});

test("a column is constant behind a filter that asks for it, also after a join without rows", async () => {
	const joined = `(SELECT number AS n, number % 2 = 0 AS b FROM numbers(12)) AS l
		CROSS JOIN (SELECT 1 AS z FROM numbers(0)) AS r WHERE b`;
	assert.equal(await run(`SELECT (b OR b) AS c, count() FROM ${joined} GROUP BY CUBE(c)`), "true\t0\nfalse\t0");
	assert.equal(await run(`SELECT DISTINCT (b OR b) AS c FROM ${joined}`), "true");
});
