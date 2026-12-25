import assert from "node:assert/strict";
import { test } from "node:test";
import { orderForErrors } from "../../src/interpreter/rewrite/index.ts";
import { check } from "./support.ts";

test("aggregate functions in the wrong place", () => {
	check(
		["select a from t where sum(a) > 1", "184: Aggregate function sum(a) is found in WHERE in query"],
		["select sum(sum(a)) from t", "184: Aggregate function sum(a) is found inside another aggregate function in query"],
		["select sum(a) as s, max(s) from t", "184: Aggregate function sum(a) is found inside another aggregate function in query"],
		[
			"select a from t group by sum(a)",
			"46: Unknown function sum. There is an aggregate function with the same name, but ordinary function is expected here",
		],
		["select sum(a) over (order by b) from t where rank() over () = 1", "184: Window function rank() OVER () is found in WHERE in query"],
		["select sum(row_number() over ()) from t", "184: Window function row_number() OVER () is found inside an aggregate function in query"],
		["select sum(a) as x from t prewhere x > 1", "184: Aggregate function sum(a) is found in PREWHERE in query"],
		[
			"select a, sum(b) as s from t group by a having s > 1 order by s",
			"SELECT a, sum(b) AS s FROM t GROUP BY a HAVING s > 1 ORDER BY s ASC",
		],
		["select sum(sum(a)) over () from t", "SELECT sum(sum(a)) OVER () FROM t"],
		[
			"select row_number() over (order by row_number() over ()) from t",
			"184: Window function row_number() OVER () is found inside window definition in query",
		],
		[
			"select sum(a) over (partition by b) from t having sum(a) over (partition by b) > 1",
			"184: Window function sum(a) OVER (PARTITION BY b) is found in HAVING in query",
		],
		["select a from t array join arr as x, arr as x", "179: Duplicate alias in ARRAY JOIN: x"],
		["select x from t array join arr as x where x > 1", "SELECT x FROM t ARRAY JOIN arr AS x WHERE x > 1"],
	);
});

test("names of missing columns", () => {
	const listed = (names: string): string[] => {
		const { required, missing } = orderForErrors(names.split(" "), (name) => name !== "number");
		return [required.join(" "), missing.join(" ")];
	};
	assert.deepEqual(listed("a b"), ["a b", "b a"]);
	assert.deepEqual(listed("number x y z xx"), ["number xx x y z", "z y x xx"]);
	assert.deepEqual(listed("c1 c2 c3 c4 c5 c6 c7 c8 c9 c10 c11 c12 c13"), [
		"c2 c13 c1 c9 c11 c4 c6 c7 c3 c12 c5 c8 c10",
		"c10 c8 c5 c12 c3 c7 c6 c4 c11 c9 c1 c13 c2",
	]);
});
