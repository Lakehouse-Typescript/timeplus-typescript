import { test } from "node:test";
import { check } from "./support.ts";

test("WITH", () => {
	check(
		[
			"with x as (select a from t), y as (select a from x) select a from y",
			"WITH x AS (SELECT a FROM t), y AS (SELECT a FROM x) SELECT a FROM y",
		],
		[
			"with x as (select a from t) select * from x as p join x as q on p.a = q.a",
			"WITH x AS (SELECT a FROM t) SELECT p.a, q.a FROM x AS p ALL INNER JOIN x AS q ON p.a = q.a",
		],
		["with 5 as x select 1 union all select x", "WITH 5 AS x SELECT 1 UNION ALL WITH 5 AS x SELECT x"],
		[
			"with x as (select 1 as a) select 1 as a union all select a from x",
			"WITH x AS (SELECT 1 AS a) SELECT 1 AS a UNION ALL WITH x AS (SELECT 1 AS a) SELECT a FROM x",
		],
		[
			"with x as (select a from t) select a from (select a from x) where a in (select a from x)",
			"WITH x AS (SELECT a FROM t) SELECT a FROM (SELECT a FROM x WHERE a IN ((SELECT a FROM x) AS _subquery1)) WHERE a IN ((SELECT a FROM x) AS _subquery2)",
		],
	);
});
