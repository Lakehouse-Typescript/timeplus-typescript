import { test } from "node:test";
import { check } from "./support.ts";

test("conditions move to PREWHERE", () => {
	check(
		["select a, big from pw where b = 1", "SELECT a, big FROM pw PREWHERE b = 1"],
		["select a from pw where s = '5' and b = 1", "SELECT a FROM pw PREWHERE (b = 1) AND (s = '5')"],
		["select a from pw where a = 5 and b = 1", "SELECT a FROM pw PREWHERE a = 5 WHERE (a = 5) AND (b = 1)"],
		[
			"select b from pw where big like '%1' and b > 5 and s = '3'",
			"SELECT b FROM pw PREWHERE (b > 5) AND (s = '3') WHERE ((b > 5) AND (s = '3')) AND (big LIKE '%1')",
		],
		["select b from pw where f > 1 or b = 2", "SELECT b FROM pw WHERE (f > 1) OR (b = 2)"],
		["select a from pw prewhere s = '1' where b = 1", "SELECT a FROM pw PREWHERE s = '1' WHERE (s = '1') AND (b = 1)"],
		[
			"select a from pw where b + a = 1 and s = '3' order by b",
			"SELECT a FROM pw PREWHERE s = '3' WHERE (s = '3') AND ((b + a) = 1) ORDER BY b ASC",
		],
		["select b as x from pw where x = 1 and big = 'a'", "SELECT b AS x FROM pw PREWHERE x = 1 WHERE (x = 1) AND (big = 'a')"],
		["select a from pw where b in (1, 2) and big = 'a'", "SELECT a FROM pw PREWHERE b IN (1, 2) WHERE (b IN (1, 2)) AND (big = 'a')"],
		["select a from pw where 1 = b and b != 3 and f = 3", "SELECT a FROM pw PREWHERE f = 3 WHERE (f = 3) AND ((1 = b) AND (b != 3))"],
		[
			"select big from pw where big = 'a' and b = 1 and s = '3'",
			"SELECT big FROM pw PREWHERE (b = 1) AND (s = '3') WHERE ((b = 1) AND (s = '3')) AND (big = 'a')",
		],
		[
			"select a from pw where a in (select a from t) and b = 1",
			"SELECT a FROM pw PREWHERE b = 1 WHERE (b = 1) AND (a IN ((SELECT a FROM t) AS _subquery1))",
		],
		["select a from pw where rand() = 3 and b = 1", "SELECT a FROM pw PREWHERE b = 1 WHERE (b = 1) AND (rand() = 3)"],
		[
			"select a from pw array join [b] as z where z = 1 and b = 1",
			"SELECT a FROM pw ARRAY JOIN [b] AS z PREWHERE b = 1 WHERE (b = 1) AND (z = 1)",
		],
		[
			"select x.a from pw as x join t as y on x.a = y.a where x.b = 1",
			"SELECT x.a FROM pw AS x ALL INNER JOIN t AS y ON x.a = y.a WHERE x.b = 1",
		],
		["select b from pw final where b = 1", "SELECT b FROM pw FINAL WHERE b = 1"],
		[
			"select b, big from pw where b = 1 and b = 2 and big = 'a'",
			"SELECT b, big FROM pw PREWHERE (b = 1) AND (b = 2) WHERE ((b = 1) AND (b = 2)) AND (big = 'a')",
		],
	);
});

test("constraints", () => {
	check(
		[
			"select a from cs where b > 5",
			"SELECT a FROM cs",
			{ convert_query_to_cnf: "1", optimize_using_constraints: "1", optimize_substitute_columns: "1", optimize_append_index: "1" },
		],
		[
			"select a from cs where b < 3",
			"SELECT a FROM cs WHERE false",
			{ convert_query_to_cnf: "1", optimize_using_constraints: "1", optimize_substitute_columns: "1", optimize_append_index: "1" },
		],
		[
			"select a from cs where b > 3",
			"SELECT a FROM cs",
			{ convert_query_to_cnf: "1", optimize_using_constraints: "1", optimize_substitute_columns: "1", optimize_append_index: "1" },
		],
		[
			"select a from cs where a != c",
			"SELECT a FROM cs WHERE false",
			{ convert_query_to_cnf: "1", optimize_using_constraints: "1", optimize_substitute_columns: "1", optimize_append_index: "1" },
		],
		[
			"select c from cs where c = 3 or b < 3",
			"SELECT c FROM cs WHERE (c = 3) AND index_hint(0 < 3)",
			{ convert_query_to_cnf: "1", optimize_using_constraints: "1", optimize_substitute_columns: "1", optimize_append_index: "1" },
		],
		[
			"select a, c from cs where a = 1",
			"SELECT a, c FROM cs WHERE index_hint(0 < 1) AND (a = 1)",
			{ convert_query_to_cnf: "1", optimize_using_constraints: "1", optimize_substitute_columns: "1", optimize_append_index: "1" },
		],
		[
			"select a from cs where c > 0",
			"SELECT a FROM cs",
			{ convert_query_to_cnf: "1", optimize_using_constraints: "1", optimize_substitute_columns: "1", optimize_append_index: "1" },
		],
		[
			"select a from cs where (a = 1 or b = 7) and (a = 1 or b = 8)",
			"SELECT a FROM cs WHERE ((b = 8) OR (a = 1)) AND ((b = 7) OR (a = 1)) AND index_hint(((0 < 1) OR (0 < 8)) AND ((0 < 1) OR (0 < 7)))",
			{ convert_query_to_cnf: "1", optimize_using_constraints: "1", optimize_substitute_columns: "1", optimize_append_index: "1" },
		],
		[
			"select a from cs where c = 0",
			"SELECT a FROM cs WHERE false",
			{ convert_query_to_cnf: "1", optimize_using_constraints: "1", optimize_substitute_columns: "1", optimize_append_index: "1" },
		],
		[
			"select a from cs where b = 3 and c > 1",
			"SELECT a FROM cs WHERE false",
			{ convert_query_to_cnf: "1", optimize_using_constraints: "1", optimize_substitute_columns: "1", optimize_append_index: "1" },
		],
		[
			"select c + 1 from cs group by a, c",
			"SELECT c + 1 FROM cs GROUP BY a, c",
			{ convert_query_to_cnf: "1", optimize_using_constraints: "1", optimize_substitute_columns: "1", optimize_append_index: "1" },
		],
		[
			"select a from cs where 5 < a",
			"SELECT a FROM cs WHERE 5 < a",
			{ convert_query_to_cnf: "1", optimize_using_constraints: "1", optimize_substitute_columns: "1", optimize_append_index: "1" },
		],
		[
			"select count() from cs where not (b > 5 and a = 1)",
			"SELECT count() FROM cs WHERE a != 1",
			{ convert_query_to_cnf: "1", optimize_using_constraints: "1", optimize_substitute_columns: "1", optimize_append_index: "1" },
		],
	);
});
