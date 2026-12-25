import { test } from "node:test";
import { check } from "./support.ts";

test("query parameters", () => {
	check(
		[
			"select {x:uint8} + 1 as y, {c:Identifier} from {tab:Identifier} where {c:Identifier} > {x:uint8}",
			"SELECT _cast(5, 'uint8') + 1 AS y, a FROM t WHERE a > _cast(5, 'uint8')",
			{ param_x: "5", param_c: "a", param_tab: "t" },
		],
		[
			"select {c:Identifier}, x.{c:Identifier} from {db:Identifier}.{tab:Identifier} as x",
			"SELECT b, x.b FROM shop.t AS x",
			{ param_c: "b", param_db: "shop", param_tab: "t" },
		],
		[
			"select {x:array(uint8)}, {s:string}, {n:nullable(uint8)}, {d:date}, {f:float64}",
			"SELECT _cast([1, 2], 'array(uint8)'), _cast('it\\'s', 'string'), _cast(NULL, 'nullable(uint8)'), _cast(19724, 'date'), _cast(0.5, 'float64')",
			{ param_x: "[1,2]", param_s: "it's", param_n: "\\N", param_d: "2024-01-02", param_f: "0.5" },
		],
		["select {t:tuple(uint8, string)}", "SELECT _cast((1, 'b'), 'tuple(uint8, string)')", { param_t: "(1,'b')" }],
		["select {x:uint8}", "456: Substitution `x` is not set", { param_y: "5" }],
		["select {x:uint8}", "456: Query parameter `x` was not set"],
		[
			"select {x:uint8}",
			"457: Value abc cannot be parsed as uint8 for query parameter 'x' because it isn't parsed completely: only 0 of 3 bytes was parsed: ",
			{ param_x: "abc" },
		],
		[
			"select {x:uint8}",
			"457: Value 5a cannot be parsed as uint8 for query parameter 'x' because it isn't parsed completely: only 1 of 2 bytes was parsed: 5",
			{ param_x: "5a" },
		],
		[
			"select a from t where a = {x:uint8} limit {l:uint64}",
			"SELECT a FROM t WHERE a = _cast(5, 'uint8') LIMIT _cast(3, 'uint64')",
			{ param_x: "5", param_l: "3" },
		],
	);
});

test("functions made with SQL", () => {
	check(
		["select rw_linear(a, 2, 3) from t", "SELECT (2 * a) + 3 FROM t"],
		["select rw_twice(a) as z, z + 1 from t", "SELECT (2 * a) + 0 AS z, z + 1 FROM t"],
		["select rw_linear(a, 2) from t", "1: Function rw_linear expects 3 arguments actual arguments 2"],
		["select rw_const(), rw_const() + a from t", "SELECT 42, 42 + a FROM t"],
		["select rw_agg(a), b from t group by b", "SELECT sum(a) / count(), b FROM t GROUP BY b"],
		["select a from t where rw_linear(a, 1, 1) > 3", "SELECT a FROM t WHERE ((1 * a) + 1) > 3"],
		["select array_map(x -> rw_linear(x, a, 1), arr) from t", "SELECT array_map(x -> ((a * x) + 1), arr) FROM t"],
		["select rw_linear(b + 1 as z, z, 1) from t", "SELECT (((b + 1) AS z) * z) + 1 FROM t"],
		[
			"select rw_alias(a), rw_alias(b) from t",
			`179: Different expressions with the same alias y:
b + 1 AS y
and
a + 1 AS y
`,
		],
		["select rw_ping(a) from t", "1: Recursive function call detected during function call rw_ping"],
		["select rw_linear(a, 2, 3) over () from t", "SELECT (2 * a) + 3 FROM t"],
		["select rw_twice(rw_twice(a)) from t order by rw_twice(a)", "SELECT (2 * ((2 * a) + 0)) + 0 FROM t ORDER BY (2 * a) + 0 ASC"],
		["with rw_twice(a) as z select z from t", "WITH (2 * a) + 0 AS z SELECT z FROM t"],
		[
			"select b from (select rw_twice(a) as b from t) where b > 1",
			"SELECT b FROM (SELECT (2 * a) + 0 AS b FROM t WHERE b > 1) WHERE b > 1",
		],
	);
});
