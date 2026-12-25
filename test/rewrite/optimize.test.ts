import { test } from "node:test";
import { check } from "./support.ts";

test("functions that lose nothing", () => {
	check(
		["select count() from t group by reverse(s)", "SELECT count() FROM t GROUP BY reverse(s)"],
		["select count() from t group by reverse_utf8(s), to_string(a)", "SELECT count() FROM t GROUP BY s, a"],
		["select count() from t group by (a, b), hex(s)", "SELECT count() FROM t GROUP BY b, a, s"],
		["select count() from t group by -a, to_fixed_string(s, 5)", "SELECT count() FROM t GROUP BY a, s"],
		["select unique(reverse(s)), unique(reverse_utf8(s)) from t", "SELECT unique(reverse(s)), unique(reverse_utf8(s)) FROM t"],
	);
});

test("chains of comparisons", () => {
	check(
		["select a from t where a = 3 or a = 2 or a = 1", "SELECT a FROM t WHERE a IN (1, 2, 3)"],
		["select a from t where a = 1 or a = 2", "SELECT a FROM t WHERE (a = 1) OR (a = 2)"],
		["select a from t where b = 1 or a = 1 or a = 2 or a = 3 or b > 5", "SELECT a FROM t WHERE (b = 1) OR (b > 5) OR (a IN (1, 2, 3))"],
		["select a from t where a = 1 or a = 2", "SELECT a FROM t WHERE a IN (1, 2)", { optimize_min_equality_disjunction_chain_length: "2" }],
		["select a = 1 or a = 2 or a = 3 as x, x from t", "SELECT a IN (1, 2, 3) AS x, x FROM t"],
		["select a from t where s = 'a' or s = 'b' or s = 'c' or s = 'a'", "SELECT a FROM t WHERE s IN ('a', 'a', 'b', 'c')"],
	);
});

test("aggregate functions", () => {
	check(
		[
			"select sum(a * 2 * 3 * -4) as x, x + 1, max(-1 * a), max(2 - a), min(a / -2), avg(2 + a * 3) from t",
			"SELECT ((sum(a) * 2) * 3) * -4 AS x, x + 1, -1 * min(a), 2 - min(a), max(a) / -2, 2 + avg(a * 3) FROM t",
		],
		["select sum(1 / a), max(1 - (2 * a)) from t", "SELECT sum(1 / a), 1 - min(2 * a) FROM t"],
		[
			"select sum(if(a = 1, 1, 0)), sum_if(1, a > 1), sum(if(a = 1, 0, 1)) from t",
			"SELECT count_if(a = 1), count_if(a > 1), count_if(NOT (a = 1)) FROM t",
		],
		[
			"select max(-1.5 * a), max(a * 0.0), max((a * 2) * (3 * 2)) from t",
			"SELECT -1.5 * min(a), max(a) * 0., max((a * 2) * (3 * 2)) FROM t",
		],
		[
			"select unique_exact(to_string(a)), unique(-a), uniq(-a), unique(-a, b), unique(a + 1) from t",
			"SELECT unique_exact(to_string(a)), unique(-a), unique(-a), unique(-a, b), unique(a + 1) FROM t",
		],
		[
			"select sum(a * 2), sum_if(1, a > 1) from t",
			"SELECT sum(a * 2), sum_if(1, a > 1) FROM t",
			{ optimize_arithmetic_operations_in_aggregate_functions: "0", optimize_rewrite_sum_if_to_count_if: "0" },
		],
		["select min(a * 2) as x from t group by b having x > 2", "SELECT min(a) * 2 AS x FROM t GROUP BY b HAVING x > 2"],
		["select sum(2 * a) over () from t", "SELECT sum(2 * a) OVER () FROM t"],
		["select any(a + 1), any_last(b) from t", "SELECT any(a + 1), any_last(b) FROM t"],
		["select any(a + 1), any(a * 2) from t", "SELECT any(a) + 1, any(a) * 2 FROM t", { optimize_move_functions_out_of_any: "1" }],
		["select max(a), sum(b) from t group by a, b", "SELECT a, sum(b) FROM t GROUP BY a, b"],
		["select max(a + b), any(a), sum(a) from t group by a, b", "SELECT a + b, a, sum(a) FROM t GROUP BY a, b"],
	);
});

test("keys", () => {
	check(
		["select 1 from t group by a, a + 1, -a", "SELECT 1 FROM t GROUP BY a, a + 1, a"],
		["select 1 from t group by to_string(a), b", "SELECT 1 FROM t GROUP BY b, a"],
		["select count() from t group by a, a", "SELECT count() FROM t GROUP BY a, a"],
		["select 1 from t group by a, rand(), a + rand()", "SELECT 1 FROM t GROUP BY a, rand(), a + rand()"],
		["select a from t group by 'x', a, b + 1, b", "SELECT a FROM t GROUP BY b, a, b + 1"],
		["select 1 from t group by foo(1), a", "46: Unknown function foo"],
		["select a from t group by a, a + 1", "SELECT a FROM t GROUP BY a, a + 1", { optimize_group_by_function_keys: "0" }],
		["select a from t group by grouping sets ((a, a + 1), (b))", "SELECT a FROM t GROUP BY GROUPING SETS ((a, a + 1), (b))"],
		["select a from t group by a, b with totals", "SELECT a FROM t GROUP BY a, b WITH TOTALS"],
		["select a from t limit 1 by a, a, b", "SELECT a FROM t LIMIT 1 BY a, b"],
		["select a from t order by a, a, b, a desc", "SELECT a FROM t ORDER BY a ASC, b ASC"],
		["select a from t order by a, a + 1, -b", "SELECT a FROM t ORDER BY a ASC, a + 1 ASC, b DESC"],
		[
			"select a from t order by a, a + 1, -b",
			"SELECT a FROM t ORDER BY a ASC, a + 1 ASC, b DESC",
			{ optimize_redundant_functions_in_order_by: "0" },
		],
		["select a from t order by -a nulls first, b", "SELECT a FROM t ORDER BY a DESC NULLS LAST, b ASC"],
		["select a from t order by -a desc, -b", "SELECT a FROM t ORDER BY a ASC, b DESC"],
		["select a from t order by a desc with fill, a desc with fill", "SELECT a FROM t ORDER BY a DESC WITH FILL, a DESC WITH FILL"],
		["select a from t order by -a", "SELECT a FROM t ORDER BY -a ASC", { optimize_monotonous_functions_in_order_by: "0" }],
		["select distinct a from (select distinct a from t)", "SELECT a FROM (SELECT DISTINCT a FROM t)"],
		["select distinct a, b from (select distinct a, b from t)", "SELECT a, b FROM (SELECT DISTINCT a, b FROM t)"],
		["select a from (select a from t order by a) order by a", "SELECT a FROM (SELECT a FROM t) ORDER BY a ASC"],
		["select sum(a) from (select a from t order by a)", "SELECT sum(a) FROM (SELECT a FROM t ORDER BY a ASC)"],
		["select a, sum(b) from (select a, b from t order by a) group by a", "SELECT a, sum(b) FROM (SELECT a, b FROM t) GROUP BY a"],
		[
			"select a from (select a from t order by a limit 1) order by a",
			"SELECT a FROM (SELECT a FROM t ORDER BY a ASC LIMIT 1) ORDER BY a ASC",
		],
		[
			"select a, group_array(b) from (select a, b from t order by a) group by a",
			"SELECT a, group_array(b) FROM (SELECT a, b FROM t ORDER BY a ASC) GROUP BY a",
		],
	);
});

test("conditions", () => {
	check(
		[
			"select if(1, a, b), if(0, a, b), multi_if(0, a, 1, b, a), multi_if(a = 1, 2, 3) from t",
			"SELECT a, b, multi_if(0, a, 1, b, a), multi_if(a = 1, 2, 3) FROM t",
		],
		["select if(1, a, b) as x, x from t", "SELECT a AS x, x FROM t"],
		["select if(null, a, b), if('a' = 'a', a, b) from t", "SELECT if(NULL, a, b), if('a' = 'a', a, b) FROM t"],
		[
			"select multi_if(a = 1, 2, 3), if(a = 1, 2, if(a = 2, 3, 4)) from t",
			"SELECT multi_if(a = 1, 2, 3), multi_if(a = 1, 2, a = 2, 3, 4) FROM t",
			{ optimize_if_chain_to_multiif: "1" },
		],
		["select if(a = 1, 2, if(a = 2, 3, 4)) from t", "SELECT multi_if(a = 1, 2, a = 2, 3, 4) FROM t", { optimize_if_chain_to_multiif: "1" }],
		[
			"select transform(a, [1, 2], ['a', 'b'], 'c'), if(a > 1, 'x', 'y') from t",
			"SELECT transform(a, [1, 2], _cast(['a', 'b'], 'array(enum8(\\'a\\' = 1, \\'b\\' = 2, \\'c\\' = 3))'), _cast('c', 'enum8(\\'a\\' = 1, \\'b\\' = 2, \\'c\\' = 3)')), if(a > 1, 'x', 'y') FROM t",
			{ optimize_if_transform_strings_to_enum: "1" },
		],
		[
			"select arr[1], length(arr), arr = [], empty(arr), n is null, tup.1 from t",
			"SELECT arr[1], `arr.size0`, arr = [], `arr.size0` = 0, `n.null`, `tup.x` FROM t",
			{ optimize_functions_to_subcolumns: "1" },
		],
		["select count(n), count(a) from t", "SELECT sum(NOT `n.null`), count(a) FROM t", { optimize_functions_to_subcolumns: "1" }],
		[
			"select a from t where a > 1 and not (b = 1 or s = 'a')",
			"SELECT a FROM t WHERE (s != 'a') AND (b != 1) AND (a > 1)",
			{ convert_query_to_cnf: "1" },
		],
		[
			"select a from t where (a = 1 and b = 2) or (a = 1 and b = 3)",
			"SELECT a FROM t WHERE ((b = 3) OR (b = 2)) AND ((b = 3) OR (a = 1)) AND ((b = 2) OR (a = 1)) AND (a = 1)",
			{ convert_query_to_cnf: "1" },
		],
		["select a from t where not (a = 1)", "SELECT a FROM t WHERE NOT (a = 1)"],
		["select a, count() from t group by a having a > 1", "SELECT a, count() FROM t WHERE a > 1 GROUP BY a"],
		["select (a, b) = (1, 2) from t", "SELECT (a, b) = (1, 2) FROM t"],
		[
			"select date_diff('year', to_date('2020-01-01'), to_date('2021-01-01'))",
			"SELECT date_diff('year', to_date('2020-01-01'), to_date('2021-01-01'))",
		],
	);
});
