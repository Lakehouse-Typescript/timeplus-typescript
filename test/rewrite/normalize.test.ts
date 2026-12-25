import { test } from "node:test";
import { check } from "./support.ts";

test("aliases", () => {
	check(
		["select 1 as x, x + 1 as y, y * 2", "SELECT 1 AS x, x + 1 AS y, y * 2"],
		[
			"select a + 1 as z from t where z > 3 group by z having z < 10 order by z",
			"SELECT a + 1 AS z FROM t WHERE (z > 3) AND (z < 10) GROUP BY z ORDER BY z ASC",
		],
		["select a as b, b as c from t", "SELECT a AS b, a AS c FROM t"],
		["select a as a from t", "SELECT a AS a FROM t"],
		["select b as a, a + 1 from t", "SELECT b AS a, a + 1 FROM t"],
		["select b + 1 as b, sum(b) from t group by b", "SELECT b + 1 AS b, sum(b) FROM t GROUP BY b", { prefer_column_name_to_alias: "1" }],
		["select b + 1 as b, sum(b) from t group by b", "SELECT b + 1 AS b, sum(b) FROM t GROUP BY b"],
		["select array_map(x -> x + a, arr) as x from t", "SELECT array_map(x -> (x + a), arr) AS x FROM t"],
		["select array_map(a -> a + 1, arr), a from t", "SELECT array_map(a -> (a + 1), arr), a FROM t"],
		["select x as y, y as x", "174: Cyclic aliases"],
		[
			"select 1 as z, 2 as z",
			`179: Different expressions with the same alias z:
2 AS z
and
1 AS z
`,
		],
		[
			"select a + 1 as z, a + 2 as z from t",
			`179: Different expressions with the same alias z:
a + 2 AS z
and
a + 1 AS z
`,
		],
		["select a as z, a as z from t", "SELECT a AS z, z FROM t"],
		["with 1 as x select x + 1", "WITH 1 AS x SELECT x + 1"],
		["with a + 1 as x, x * 2 as y select y from t", "WITH a + 1 AS x, x * 2 AS y SELECT y FROM t"],
		["with x as (select 1 as a) select * from x", "WITH x AS (SELECT 1 AS a) SELECT x.a FROM x"],
		["with x as (select 1 as a) select y.a from x as y", "WITH x AS (SELECT 1 AS a) SELECT y.a FROM x AS y"],
		["with x as (select 1 as a) select a in x from t", "WITH x AS (SELECT 1 AS a) SELECT a IN (x AS _subquery1) FROM t"],
		["select 1 in (select 1), 2 in (select 2)", "SELECT 1 IN ((SELECT 1) AS _subquery1), 2 IN ((SELECT 2) AS _subquery2)"],
		["select a in u from t", "SELECT a IN (u) FROM t"],
		["select 1 as `a.b`, a.b", "SELECT 1 AS `a.b`, `a.b`"],
	);
});

test("names of functions", () => {
	check(
		["select SUM(a), Count(*), Plus(1, 1), IF(1, 2, 3) from t", "SELECT sum(a), count(), 1 + 1, 2 FROM t"],
		[
			"select count(1), count('a'), count(null), count(a), sum(1), sum(1.0), sum(null) from t",
			"SELECT count(), count(), count(NULL), count(a), count(), sum(1.), sum(NULL) FROM t",
		],
		["select COUNT(distinct a) from t", "SELECT unique_exact(a) FROM t"],
		["select count(distinct a, b) from t", "SELECT unique_exact(a, b) FROM t"],
		["select sum(distinct a) from t", "SELECT sum_distinct(a) FROM t"],
		["select sum_if(distinct a, a > 1) from t", "SELECT sum_distinct_if(a, a > 1) FROM t"],
		["select count(distinct a) from t", "SELECT unique_hll12(a) FROM t", { count_distinct_implementation: "uniq_hll12" }],
		["select sum(a), avg(a), count(a) from t", "SELECT sum(a), avg(a), count(a) FROM t", { optimize_syntax_fuse_functions: "1" }],
		[
			"select sum(a), count(a), max(a), avg(b) from t",
			"SELECT sum_or_null(a), count(a), max_or_null(a), avg_or_null(b) FROM t",
			{ aggregate_functions_null_for_empty: "1" },
		],
		[
			"select a in (1, null), a not in (1, 2), n global in (1) from t",
			"SELECT null_in(a, (1, NULL)), not_null_in(a, (1, 2)), global_null_in(n, 1) FROM t",
			{ transform_null_in: "1" },
		],
		[
			"select exists(select 1 from t), not exists(select a from t where a > 1)",
			"SELECT 1 IN ((SELECT 1 FROM (SELECT 1 FROM t) LIMIT 1) AS _subquery1), NOT (1 IN ((SELECT 1 FROM (SELECT a FROM t WHERE a > 1) LIMIT 1) AS _subquery2))",
		],
		[
			"select a from t where exists(select a from u)",
			"SELECT a FROM t WHERE 1 IN ((SELECT 1 FROM (SELECT a FROM u) LIMIT 1) AS _subquery1)",
		],
	);
});

test("positions", () => {
	check(
		["select a, b from t order by 2, 1 desc", "SELECT a, b FROM t ORDER BY b ASC, a DESC", { enable_positional_arguments: "1" }],
		["select a, sum(b) from t group by 1", "SELECT a, sum(b) FROM t GROUP BY a", { enable_positional_arguments: "1" }],
		["select a, b from t limit 1 by 2", "SELECT a, b FROM t LIMIT 1 BY b", { enable_positional_arguments: "1" }],
		[
			"select a, sum(b) from t group by 2",
			"43: Illegal value (aggregate function) for positional argument in GROUP BY",
			{ enable_positional_arguments: "1" },
		],
		[
			"select a from t order by 2",
			"43: Positional argument out of bounds: 2 (expected in range [1, 1]",
			{ enable_positional_arguments: "1" },
		],
		[
			"select a from t order by 0",
			"43: Positional argument out of bounds: 0 (expected in range [1, 1]",
			{ enable_positional_arguments: "1" },
		],
		["select a from t order by -1", "SELECT a FROM t ORDER BY -1 ASC", { enable_positional_arguments: "1" }],
		["select 5, a from t group by 1, a", "SELECT 5, a FROM t GROUP BY a", { enable_positional_arguments: "1" }],
		["select 1 as x, a from t order by 1", "SELECT 1 AS x, a FROM t ORDER BY x ASC", { enable_positional_arguments: "1" }],
		["select * from t order by 2", "SELECT t.a, t.b, t.s, t.n, t.arr, t.tup FROM t ORDER BY t.b ASC", { enable_positional_arguments: "1" }],
		["select a, b from t order by 2", "SELECT a, b FROM t ORDER BY 2 ASC"],
	);
});

test("unions", () => {
	check(
		["select 1 union all select 2", "SELECT 1 UNION ALL SELECT 2"],
		["select 1 union select 2", "SELECT 1 UNION ALL SELECT 2"],
		[
			"select 1 union select 2",
			"558: Expected ALL or DISTINCT in SelectWithUnion query, because setting (union_default_mode) is empty",
			{ union_default_mode: "" },
		],
		["select 1 union select 2", "SELECT 1 UNION DISTINCT SELECT 2", { union_default_mode: "DISTINCT" }],
		[
			"select 1 union all select 2 union distinct select 3 union all select 4",
			" (SELECT 1 UNION DISTINCT SELECT 2 UNION DISTINCT SELECT 3) UNION ALL SELECT 4",
		],
		["(select 1 union distinct select 2) union all select 3", " (SELECT 1 UNION DISTINCT SELECT 2) UNION ALL SELECT 3"],
		["select 1 union all (select 2 union all select 3)", "SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3"],
		["((select 1))", "SELECT 1"],
		["select 1 intersect select 2", "SELECT 1 INTERSECT SELECT 2"],
		["select 1 union all select 2 intersect select 3", "SELECT 1 UNION ALL SELECT 2 INTERSECT SELECT 3"],
		["select 1 except select 2 union all select 3", "SELECT 1 EXCEPT SELECT 2 UNION ALL SELECT 3"],
		["with 1 as x select x union all select x", "WITH 1 AS x SELECT x UNION ALL WITH 1 AS x SELECT x"],
	);
});
