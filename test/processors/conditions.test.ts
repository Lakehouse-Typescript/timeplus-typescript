import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./support.ts";

// All expected values come from Proton 3.0.33.

test("constant conditions have to be bool or uint8", async () => {
	const refused = (type: string): string =>
		`Code: 59. DB::Exception: Illegal type ${type} of column for constant filter. Must be bool or nullable(bool). (ILLEGAL_TYPE_OF_COLUMN_FOR_FILTER)`;
	assert.equal(await run("SELECT number FROM numbers(2) WHERE 1"), "0\n1");
	assert.equal(await run("SELECT number FROM numbers(2) WHERE 1::low_cardinality(uint8)"), "0\n1");
	assert.equal(await run("SELECT number FROM numbers(2) WHERE null"), "");
	assert.equal(await run("SELECT number FROM numbers(2) WHERE 300"), refused("uint16"));
	assert.equal(await run("SELECT number FROM numbers(2) WHERE 1::nullable(uint16)"), refused("nullable(uint16)"));
	assert.equal(await run("SELECT * FROM (SELECT number, 1.5 AS a FROM numbers(2)) WHERE a"), refused("float64"));
	assert.equal(await run("SELECT count() FROM numbers(2) HAVING 300"), refused("uint16"));
	assert.equal(
		await run("SELECT number FROM numbers(2) WHERE materialize(300)"),
		"Code: 59. DB::Exception: Illegal type uint16 of column for filter. Must be bool, uint8, nullable(bool), nullable(uint8) or const variants of them. (ILLEGAL_TYPE_OF_COLUMN_FOR_FILTER)",
	);
});

test("errors of functions come without rows too", async () => {
	assert.equal(
		await run("SELECT if(number = 5, 1::decimal(10, 2), 2::decimal(10, 0)) FROM numbers(0)"),
		"Code: 48. DB::Exception: Conditional functions with different decimal scales. (NOT_IMPLEMENTED)",
	);
	assert.equal(
		await run("SELECT x::string FROM (SELECT null AS x FROM numbers(0))"),
		"Code: 70. DB::Exception: Cannot convert NULL to a non-nullable type. (CANNOT_CONVERT_TYPE)",
	);
	assert.equal(
		await run("SELECT cast((1, 'x'::low_cardinality(string)), 'uint8')"),
		"Code: 43. DB::Exception: Illegal type tuple(uint8, string) of argument of function to_uint8. (ILLEGAL_TYPE_OF_ARGUMENT)",
	);
	assert.equal(
		await run("SELECT number, max(number), min(number), avg(number) FROM numbers(3)"),
		"Code: 215. DB::Exception: Column `number` is not under aggregate function and not in GROUP BY. Have columns: ['avg(number)','min(number)','max(number)']. (NOT_AN_AGGREGATE)",
	);
});

test("lambdas that are put off, and that stay among the columns", async () => {
	const settings = { short_circuit_function_evaluation: "force_enable" };
	assert.equal(await run("SELECT number FROM numbers(5) WHERE number > 2 AND array_exists(x -> x = 1, range(number))", settings), "3\n4");
	assert.equal(await run("SELECT if(number > 1, array_map(x -> x + 1, range(number)), []) FROM numbers(3)", settings), "[]\n[]\n[1,2]");
	assert.equal(await run("SELECT number AS c FROM numbers(2) ARRAY JOIN array_map(x -> 1, [1, 2]) AS e LIMIT 1 BY c"), "0\n1");
});

test("additional filters with IN", async () => {
	const filtered = (additional_result_filter: string): Promise<string> =>
		run("SELECT n FROM (SELECT number AS n FROM numbers(5))", { additional_result_filter });
	assert.equal(await filtered("n IN (1, 2)"), "1\n2");
	assert.equal(await filtered("n IN (SELECT 3)"), "3");
});

test("what IN gives for a low_cardinality in a subquery has the type that the query around it expects", async () => {
	const inner = "(SELECT 1 AS k, to_low_cardinality(null_if('a', 'a')) IN (SELECT '1') AS x)";
	assert.equal(await run(`SELECT x, to_type_name(x), x = 1 FROM ${inner}`), "\\N\tlow_cardinality(nullable(bool))\t\\N");
	assert.equal(
		await run(`SELECT r.x, to_type_name(r.x) FROM (SELECT 1 AS k) AS l JOIN ${inner} AS r ON l.k = r.k`),
		"\\N\tlow_cardinality(nullable(bool))",
	);
});

test("a constant null makes the whole result a constant, whatever the other arguments are", async () => {
	const nothing = "null::nullable(int32)";
	assert.equal(
		await run(`SELECT is_constant(number + ${nothing}), dump_column_structure(number + ${nothing}) FROM numbers(3) LIMIT 1 BY 1`),
		"true\tnullable(int64), const(size = 3, nullable(size = 1, int64(size = 1), uint8(size = 1)))",
	);
	assert.equal(
		await run(`SELECT dump_column_structure(to_low_cardinality(number) + ${nothing}) FROM numbers(3) LIMIT 1 BY 1`),
		"low_cardinality(nullable(int64)), const(size = 3, ColumnLowCardinality(size = 1, uint8(size = 1), ColumnUnique(size = 2, int64(size = 2))))",
	);
	const count = "(SELECT count() AS c FROM numbers(3))";
	// As the condition is a constant it stays above the aggregation, which has a row even if none comes to it.
	assert.equal(await run(`SELECT 1 FROM ${count} WHERE null::nullable(string) NOT IN (SELECT '1')`), "");
	assert.equal(await run(`SELECT 1 FROM ${count} WHERE null::low_cardinality(nullable(string)) NOT IN (SELECT '1')`), "");
	assert.equal(await run(`SELECT 1 FROM ${count} WHERE 2 IN (SELECT 1)`), "1");
	assert.equal(await run(`SELECT c FROM ${count} WHERE if_null(c = ${nothing}, true)`), "3");
	assert.equal(await run(`SELECT number FROM numbers(3) WHERE to_nullable(1) + (number + ${nothing})`), "");
	assert.equal(await run("SELECT number FROM numbers(2) WHERE null::nullable(float64)"), "");
});

test("conditions that turn out to be constant go away", async () => {
	// Without them the column of the order is found, which Proton loses otherwise.
	const largest = (condition: string) =>
		run(`SELECT max(n) OVER () FROM (SELECT number AS n, number AS b, 1 AS one FROM numbers(2)) AS t WHERE ${condition} ORDER BY t.b DESC`);
	for (const condition of ["coalesce(2, n) IN (0, 2)", "if_null(2, n) = 2", "one IN (0, 1)", "(one, 2) IN ((1, 2))"]) {
		assert.equal(await largest(condition), "1\n1", condition);
	}
	const lost =
		"Code: 10. DB::Exception: Not found column b in block. There are only columns: n, max(n) OVER (). (NOT_FOUND_COLUMN_IN_BLOCK)";
	assert.equal(await largest("n IN (0, 1)"), lost);
	assert.equal(await largest("one NOT IN (0, 1)"), lost);
	assert.equal(
		await run(
			`SELECT dump_column_structure(if_null(3, number)), dump_column_structure(one IN (0, 1)), dump_column_structure(one IN (SELECT 1)) FROM (SELECT number, 1 AS one FROM numbers(2)) LIMIT 1 BY 1`,
		),
		"uint8, const(size = 2, uint8(size = 1))\tbool, const(size = 2, uint8(size = 1))\tbool, uint8(size = 2)",
	);
});
