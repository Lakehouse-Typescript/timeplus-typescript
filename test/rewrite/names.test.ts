import { test } from "node:test";
import { check } from "./support.ts";

test("asterisks", () => {
	check(
		["select * from t", "SELECT t.a, t.b, t.s, t.n, t.arr, t.tup FROM t"],
		["select t.* from t", "SELECT t.a, t.b, t.s, t.n, t.arr, t.tup FROM t"],
		["select x.* from t as x", "SELECT x.a, x.b, x.s, x.n, x.arr, x.tup FROM t AS x"],
		["select *, a from t", "SELECT t.a, t.b, t.s, t.n, t.arr, t.tup, a FROM t"],
		["select * except (a, b) from t", "SELECT t.s, t.n, t.arr, t.tup FROM t"],
		["select * except a except b from t", "SELECT t.s, t.n, t.arr, t.tup FROM t"],
		["select * replace (a + 1 as a) from t", "SELECT a + 1 AS a, t.b, t.s, t.n, t.arr, t.tup FROM t"],
		["select columns('^[ab]$') from t", "SELECT t.a, t.b FROM t"],
		["select columns('^[ab]$') apply to_string from t", "SELECT to_string(t.a), to_string(t.b) FROM t"],
		["select columns(a, s) from t", "SELECT a, s FROM t"],
		["select * except (s, n, arr, tup) apply(sum) from t", "SELECT sum(t.a), sum(t.b) FROM t"],
		["select columns('^[ab]$') apply(x -> x + 1) from t", "SELECT t.a + 1, t.b + 1 FROM t"],
		[
			"select x.* from t as x join u as y on x.a = y.a",
			"SELECT x.a, x.b, x.s, x.n, x.arr, x.tup FROM t AS x ALL INNER JOIN u AS y ON x.a = y.a",
		],
		[
			"select * from t as x join u as y on x.a = y.a",
			"SELECT x.a, x.b, x.s, x.n, x.arr, x.tup, y.a, y.c FROM t AS x ALL INNER JOIN u AS y ON x.a = y.a",
		],
		[
			"select * from t as x join u as y using (a)",
			"SELECT x.a, x.b, x.s, x.n, x.arr, x.tup, y.c FROM t AS x ALL INNER JOIN u AS y USING (a)",
		],
		["select y.* from t as x join u as y using (a)", "SELECT y.a, y.c FROM t AS x ALL INNER JOIN u AS y USING (a)"],
		[
			"select * except(tup, arr, n) from t as x join u as y on x.a = y.a",
			"SELECT x.a, x.b, x.s, y.a, y.c FROM t AS x ALL INNER JOIN u AS y ON x.a = y.a",
		],
		["select *", "SELECT dummy"],
		["select count(*) from t", "SELECT count() FROM t"],
		["select * except strict (a, z) from t", "16: Columns transformer EXCEPT expects following column(s) : z"],
		["select * except (z) from t", "SELECT t.a, t.b, t.s, t.n, t.arr, t.tup FROM t"],
		["select x.* from t", "47: Unknown qualified identifier: x"],
		["select * replace strict (1 as z) from t", "16: Columns transformer REPLACE expects following column(s) : z"],
		["select columns('zzz') from t", "51: Empty list of columns in SELECT query"],
		["select t.a, shop.t.b from t", "SELECT t.a, t.b FROM t"],
		["select x.a, a, t.a from t as x", "SELECT x.a, a, t.a FROM t AS x"],
	);
});

test("names of joined tables", () => {
	check(
		["select x.a, y.a, b, c from t as x join u as y on x.a = y.a", "SELECT x.a, y.a, b, c FROM t AS x ALL INNER JOIN u AS y ON x.a = y.a"],
		[
			"select a from t as x join u as y on x.a = y.a where y.a > 1",
			"SELECT a FROM t AS x ALL INNER JOIN u AS y ON x.a = y.a WHERE y.a > 1",
		],
		[
			"select x.b as z, y.c from t as x left join u as y on x.a = y.a and z > 1",
			"SELECT x.b AS z, y.c FROM t AS x ALL LEFT JOIN u AS y ON (x.a = y.a) AND (z > 1)",
		],
		["select y.c from t as x join u as y using a where a = 1", "SELECT y.c FROM t AS x ALL INNER JOIN u AS y USING (a) WHERE a = 1"],
		["select 1 from t as x join u as y using (a, a)", "SELECT 1 FROM t AS x ALL INNER JOIN u AS y USING (a)"],
	);
});

test("joins of many tables", () => {
	check(
		[
			"select x.a, y.c, z.c from t as x join u as y on x.a = y.a join u as z on y.a = z.a",
			"SELECT x.`--x.a` AS `x.a`, y.`--y.c` AS `y.c`, z.c AS `z.c` FROM (SELECT x.a AS `--x.a`, y.a AS `--y.a`, y.c AS `--y.c` FROM t AS x ALL INNER JOIN u AS y ON `--x.a` = `--y.a`) AS `--.s` ALL INNER JOIN u AS z ON y.`--y.a` = z.a",
		],
		[
			"select x.b, y.c, z.c from t as x join u as y on x.a = y.a left join u as z on x.a = z.a where z.c = 'a' and x.b > 1",
			"SELECT x.b AS `x.b`, y.`--y.c` AS `y.c`, z.c AS `z.c` FROM (SELECT b, x.a AS `--x.a`, y.a AS `--y.a`, y.c AS `--y.c` FROM t AS x ALL INNER JOIN u AS y ON `--x.a` = `--y.a` WHERE x.b > 1) AS `--.s` ALL LEFT JOIN u AS z ON x.`--x.a` = z.a WHERE (z.c = 'a') AND (x.b > 1)",
		],
		[
			"select x.b, y.c from t as x, u as y where x.a = y.a",
			"SELECT x.b, y.c FROM t AS x ALL INNER JOIN u AS y ON x.a = y.a WHERE x.a = y.a",
		],
		["select x.b, y.c from t as x, u as y", "SELECT x.b, y.c FROM t AS x CROSS JOIN u AS y"],
		[
			"select x.b, y.c from t as x, u as y where x.a = y.a and x.b > 1 or x.a = y.a and y.c = 'a'",
			"SELECT x.b, y.c FROM t AS x CROSS JOIN u AS y WHERE ((x.a = y.a) AND (x.b > 1)) OR ((x.a = y.a) AND (y.c = 'a'))",
		],
		[
			"select x.b, z.c from t as x, u as y, u as z where x.a = y.a and y.a = z.a",
			"SELECT x.b AS `x.b`, z.c AS `z.c` FROM (SELECT b, x.a AS `--x.a`, y.a AS `--y.a` FROM t AS x ALL INNER JOIN u AS y ON `--x.a` = `--y.a` WHERE `--x.a` = `--y.a`) AS `--.s` ALL INNER JOIN u AS z ON y.`--y.a` = z.a WHERE (x.`--x.a` = y.`--y.a`) AND (y.`--y.a` = z.a)",
		],
		[
			"select x.b, y.c from t as x, u as y where x.a = y.a",
			"SELECT x.b, y.c FROM t AS x CROSS JOIN u AS y WHERE x.a = y.a",
			{ cross_to_inner_join_rewrite: "0" },
		],
		[
			"select x.b, y.c from t as x, u as y where x.b = 1",
			`80: Failed to rewrite comma join to INNER. Please, try to simplify WHERE section or set the setting \`cross_to_inner_join_rewrite\` to 1 to allow slow CROSS JOIN for this case (cannot rewrite '
CROSS JOIN ...  WHERE x.b = 1' to INNER JOIN)`,
			{ cross_to_inner_join_rewrite: "2" },
		],
		[
			"select x.b, y.c from t as x join u as y on x.a = y.a",
			"417: Expected ANY or ALL in JOIN section, because setting (join_default_strictness) is empty",
			{ join_default_strictness: "" },
		],
		[
			"select x.b, y.c from t as x join u as y on x.a = y.a",
			"SELECT x.b, y.c FROM t AS x ANY INNER JOIN u AS y ON x.a = y.a",
			{ join_default_strictness: "ANY" },
		],
		[
			"select * from t as x any inner join u as y on x.a = y.a",
			"SELECT x.a, x.b, x.s, x.n, x.arr, x.tup, y.a, y.c FROM t AS x ANY INNER JOIN u AS y ON x.a = y.a",
		],
		["select 1 from t as x semi join u as y on x.a = y.a", "SELECT 1 FROM t AS x SEMI LEFT JOIN u AS y ON x.a = y.a"],
		[
			"select 1 from t as x any inner join u as y on x.a = y.a",
			"SELECT 1 FROM t AS x SEMI LEFT JOIN u AS y ON x.a = y.a",
			{ any_join_distinct_right_table_keys: "1" },
		],
		[
			"select x.a from t as x join u as y on x.a = y.a join u as z using (a)",
			"SELECT x.`--x.a` AS `x.a` FROM (SELECT x.a AS `--x.a`, y.a AS `--y.a` FROM t AS x ALL INNER JOIN u AS y ON `--x.a` = `--y.a`) AS `--.s` ALL INNER JOIN u AS z USING (a)",
		],
	);
});
