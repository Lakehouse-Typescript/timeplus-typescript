import { test } from "node:test";
import { check } from "./support.ts";

test("conditions go into subqueries", () => {
	check(
		["select a from (select a, b from t) where a = 1", "SELECT a FROM (SELECT a, b FROM t WHERE a = 1) WHERE a = 1"],
		[
			"select a from (select a + 1 as a from t) as x where x.a = 1 and 1 = 1",
			"SELECT a FROM (SELECT a + 1 AS a FROM t WHERE (1 = 1) AND (a = 1)) AS x WHERE (x.a = 1) AND (1 = 1)",
		],
		[
			"select a from (select a, sum(b) as s from t group by a) where s > 1 and a = 2",
			"SELECT a FROM (SELECT a, sum(b) AS s FROM t WHERE a = 2 GROUP BY a HAVING s > 1) WHERE (s > 1) AND (a = 2)",
		],
		["select a from (select a from t limit 10) where a = 1", "SELECT a FROM (SELECT a FROM t LIMIT 10) WHERE a = 1"],
		[
			"select a from (select a from t union all select b from t) where a = 1",
			"SELECT a FROM (SELECT a FROM t WHERE a = 1 UNION ALL SELECT b FROM t WHERE b = 1) WHERE a = 1",
		],
		[
			"select r from (select a, rank() over (partition by a order by a) as r from t) where r = 1",
			"SELECT r FROM (SELECT a, rank() OVER (PARTITION BY a ORDER BY a ASC) AS r FROM t) WHERE r = 1",
		],
		[
			"select a from (select a, rank() over (partition by a order by a) as r from t) where a = 1",
			"SELECT a FROM (SELECT a, rank() OVER (PARTITION BY a ORDER BY a ASC) AS r FROM t) WHERE a = 1",
		],
		["select a from (select a, rand() as r from t) where r = 1", "SELECT a FROM (SELECT a, rand() AS r FROM t WHERE r = 1) WHERE r = 1"],
		[
			"select x from (select array_join(arr) as x from t) where x = 1",
			"SELECT x FROM (SELECT array_join(arr) AS x FROM t WHERE x = 1) WHERE x = 1",
		],
		[
			"select a from (select a from t) where a in (select a from u)",
			"SELECT a FROM (SELECT a FROM t WHERE a IN ((SELECT a FROM u) AS _subquery1)) WHERE a IN ((SELECT a FROM u) AS _subquery2)",
		],
		["select a from (select a from t) where rand() = 1", "SELECT a FROM (SELECT a FROM t) WHERE rand() = 1"],
		["select a from (select distinct a from t) where a = 1", "SELECT a FROM (SELECT DISTINCT a FROM t WHERE a = 1) WHERE a = 1"],
		[
			"select a from (select a from t) where a = 1",
			"SELECT a FROM (SELECT a FROM t) WHERE a = 1",
			{ enable_optimize_predicate_expression: "0" },
		],
		[
			"select a from (select a, sum(b) as s from t group by a) where s > 1",
			"SELECT a FROM (SELECT a, sum(b) AS s FROM t GROUP BY a HAVING s > 1) WHERE s > 1",
			{ enable_optimize_predicate_expression_to_final_subquery: "0" },
		],
		[
			"select x.a from (select a from t) as x join (select a, c from u) as y on x.a = y.a where x.a = 1 and y.c = 'a' and x.a = y.a",
			"SELECT x.a FROM (SELECT a FROM t WHERE x.a = 1) AS x ALL INNER JOIN (SELECT a, c FROM u WHERE y.c = 'a') AS y ON x.a = y.a WHERE (x.a = 1) AND (y.c = 'a') AND (x.a = y.a)",
		],
		[
			"select x.a from (select a from t) as x left join (select a, c from u) as y on x.a = y.a where x.a = 1 and y.c = 'a'",
			"SELECT x.a FROM (SELECT a FROM t WHERE x.a = 1) AS x ALL LEFT JOIN (SELECT a, c FROM u) AS y ON x.a = y.a WHERE (x.a = 1) AND (y.c = 'a')",
		],
		[
			"select x.a from (select a from t) as x right join (select a, c from u) as y on x.a = y.a where x.a = 1 and y.c = 'a'",
			"SELECT x.a FROM (SELECT a FROM t) AS x ALL RIGHT JOIN (SELECT a, c FROM u WHERE y.c = 'a') AS y ON x.a = y.a WHERE (x.a = 1) AND (y.c = 'a')",
		],
		[
			"select x.a from (select a from t) as x full join (select a, c from u) as y on x.a = y.a where x.a = 1 and y.c = 'a'",
			"SELECT x.a FROM (SELECT a FROM t) AS x ALL FULL OUTER JOIN (SELECT a, c FROM u) AS y ON x.a = y.a WHERE (x.a = 1) AND (y.c = 'a')",
		],
		[
			"select a from (select a from (select a from t)) where a = 1",
			"SELECT a FROM (SELECT a FROM (SELECT a FROM t WHERE a = 1) WHERE a = 1) WHERE a = 1",
		],
		[
			"select a from (select a, count() as c from t group by a with totals) where c = 1",
			"SELECT a FROM (SELECT a, count() AS c FROM t GROUP BY a WITH TOTALS HAVING c = 1) WHERE c = 1",
		],
		[
			"select a from (select a from t group by a having a = 3) where a = 1",
			"SELECT a FROM (SELECT a FROM t WHERE (a = 3) AND (a = 1) GROUP BY a) WHERE a = 1",
		],
		["select b, sum(a) as s from t group by b having b = 1 and s > 1", "SELECT b, sum(a) AS s FROM t WHERE b = 1 GROUP BY b HAVING s > 1"],
	);
});
