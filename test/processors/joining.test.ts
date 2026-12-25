import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./support.ts";

// All expected values come from Proton 3.0.33.

test("kinds and strictness", async () => {
	assert.equal(
		await run(
			"SELECT a, b, c FROM (SELECT number % 4 AS a, number AS b FROM numbers(6)) AS l INNER JOIN (SELECT number % 3 AS a, number AS c FROM numbers(5)) AS r USING (a)",
		),
		"0\t0\t0\n0\t0\t3\n1\t1\t1\n1\t1\t4\n2\t2\t2\n0\t4\t0\n0\t4\t3\n1\t5\t1\n1\t5\t4",
	);
	assert.equal(
		await run(
			"SELECT a, b, c FROM (SELECT number % 4 AS a, number AS b FROM numbers(6)) AS l LEFT JOIN (SELECT number % 3 AS a, number AS c FROM numbers(5)) AS r USING (a)",
		),
		"0\t0\t0\n0\t0\t3\n1\t1\t1\n1\t1\t4\n2\t2\t2\n3\t3\t0\n0\t4\t0\n0\t4\t3\n1\t5\t1\n1\t5\t4",
	);
	assert.equal(
		await run(
			"SELECT a, b, c FROM (SELECT number % 4 AS a, number AS b FROM numbers(6)) AS l RIGHT JOIN (SELECT number + 2 AS a, number AS c FROM numbers(5)) AS r USING (a)",
		),
		"2\t2\t0\n3\t3\t1\n4\t0\t2\n5\t0\t3\n6\t0\t4",
	);
	assert.equal(
		await run(
			"SELECT a, b, c FROM (SELECT number % 4 AS a, number AS b FROM numbers(6)) AS l FULL JOIN (SELECT number + 2 AS a, number AS c FROM numbers(5)) AS r USING (a)",
		),
		"0\t0\t0\n1\t1\t0\n2\t2\t0\n3\t3\t1\n0\t4\t0\n1\t5\t0\n4\t0\t2\n5\t0\t3\n6\t0\t4",
	);
	assert.equal(
		await run(
			"SELECT a, b, c FROM (SELECT number % 4 AS a, number AS b FROM numbers(6)) AS l FULL JOIN (SELECT number + 2 AS a, number AS c FROM numbers(5)) AS r USING (a)",
			{ join_use_nulls: "1" },
		),
		"0\t0\t\\N\n1\t1\t\\N\n2\t2\t0\n3\t3\t1\n0\t4\t\\N\n1\t5\t\\N\n4\t\\N\t2\n5\t\\N\t3\n6\t\\N\t4",
	);
	assert.equal(
		await run(
			"SELECT a, b, c FROM (SELECT number % 4 AS a, number AS b FROM numbers(6)) AS l ANY LEFT JOIN (SELECT number % 3 AS a, number AS c FROM numbers(5)) AS r USING (a)",
		),
		"0\t0\t0\n1\t1\t1\n2\t2\t2\n3\t3\t0\n0\t4\t0\n1\t5\t1",
	);
	assert.equal(
		await run(
			"SELECT a, b, c FROM (SELECT number % 4 AS a, number AS b FROM numbers(6)) AS l ANY INNER JOIN (SELECT number % 3 AS a, number AS c FROM numbers(5)) AS r USING (a)",
		),
		"0\t0\t0\n1\t1\t1\n2\t2\t2",
	);
	assert.equal(
		await run(
			"SELECT a, b FROM (SELECT number % 4 AS a, number AS b FROM numbers(6)) AS l LEFT SEMI JOIN (SELECT number % 3 AS a FROM numbers(5)) AS r USING (a)",
		),
		"0\t0\n1\t1\n2\t2\n0\t4\n1\t5",
	);
	assert.equal(
		await run(
			"SELECT a, b FROM (SELECT number % 4 AS a, number AS b FROM numbers(6)) AS l LEFT ANTI JOIN (SELECT number % 3 AS a FROM numbers(5)) AS r USING (a)",
		),
		"3\t3",
	);
	assert.equal(
		await run("SELECT l.number, r.number FROM numbers(3) AS l CROSS JOIN numbers(2) AS r"),
		"0\t0\n0\t1\n1\t0\n1\t1\n2\t0\n2\t1",
	);
});

test("nearest rows", async () => {
	assert.equal(
		await run(
			"SELECT k, t, v FROM (SELECT number % 2 AS k, number * 3 AS t FROM numbers(6)) AS l ASOF LEFT JOIN (SELECT number % 2 AS k, number * 4 AS s, number AS v FROM numbers(4)) AS r ON l.k = r.k AND l.t >= r.s",
		),
		"0\t0\t0\n1\t3\t0\n0\t6\t0\n1\t9\t1\n0\t12\t2\n1\t15\t3",
	);
	assert.equal(
		await run(
			"SELECT k, t, v FROM (SELECT number % 2 AS k, number * 3 AS t FROM numbers(6)) AS l ASOF INNER JOIN (SELECT number % 2 AS k, number * 4 AS s, number AS v FROM numbers(4)) AS r ON l.k = r.k AND l.t < r.s",
		),
		"0\t0\t2\n1\t3\t1\n0\t6\t2\n1\t9\t3",
	);
});

test("conditions besides the keys", async () => {
	assert.equal(
		await run(
			"SELECT l.a, b, c FROM (SELECT number % 4 AS a, number AS b FROM numbers(6)) AS l LEFT JOIN (SELECT number % 3 AS a, number AS c FROM numbers(5)) AS r ON l.a = r.a AND l.b > 2 AND r.c < 4",
		),
		"0\t0\t0\n1\t1\t0\n2\t2\t0\n3\t3\t0\n0\t4\t0\n0\t4\t3\n1\t5\t1",
	);
	assert.equal(
		await run(
			"SELECT l.a, b, c FROM (SELECT number % 4 AS a, number AS b FROM numbers(6)) AS l INNER JOIN (SELECT number AS a, number * 2 AS c FROM numbers(5)) AS r ON l.a = r.a OR l.b = r.c",
		),
		"0\t0\t0\n1\t1\t2\n2\t2\t4\n2\t2\t2\n3\t3\t6\n0\t4\t0\n0\t4\t4\n1\t5\t2",
	);
});

test("null and nan never match", async () => {
	assert.equal(
		await run(
			"SELECT a, b FROM (SELECT if(number = 1, null, number) AS a FROM numbers(3)) AS l LEFT JOIN (SELECT if(number = 1, null, number) AS a, number + 5 AS b FROM numbers(3)) AS r USING (a)",
		),
		"0\t5\n\\N\t0\n2\t7",
	);
	assert.equal(
		await run(
			"SELECT a, b FROM (SELECT if(number = 1, null, number) AS a FROM numbers(3)) AS l LEFT JOIN (SELECT if(number = 1, null, number) AS a, number + 5 AS b FROM numbers(3)) AS r USING (a)",
			{ join_algorithm: "full_sorting_merge" },
		),
		"0\t5\n2\t7\n\\N\t0",
	);
});

test("order of rows of other algorithms", async () => {
	assert.equal(
		await run(
			"SELECT a, b, c FROM (SELECT number * 5 % 4 AS a, number AS b FROM numbers(8)) AS l INNER JOIN (SELECT number * 7 % 3 AS a, number AS c FROM numbers(7)) AS r USING (a)",
			{ join_algorithm: "partial_merge" },
		),
		[
			"0\t0\t0",
			"0\t4\t0",
			"0\t0\t3",
			"0\t4\t3",
			"0\t0\t6",
			"0\t4\t6",
			"1\t1\t1",
			"1\t5\t1",
			"1\t1\t4",
			"1\t5\t4",
			"2\t2\t2",
			"2\t6\t2",
			"2\t2\t5",
			"2\t6\t5",
		].join("\n"),
	);
	assert.equal(
		await run(
			"SELECT a, b, c FROM (SELECT number * 5 % 4 AS a, number AS b FROM numbers(8)) AS l INNER JOIN (SELECT number * 7 % 3 AS a, number AS c FROM numbers(7)) AS r USING (a)",
			{ join_algorithm: "partial_merge", max_joined_block_size_rows: "3" },
		),
		[
			"0\t0\t0",
			"0\t4\t0",
			"0\t0\t3",
			"0\t4\t3",
			"0\t0\t6",
			"0\t4\t6",
			"1\t1\t1",
			"1\t5\t1",
			"1\t1\t4",
			"1\t5\t4",
			"2\t2\t2",
			"2\t6\t2",
			"2\t2\t5",
			"2\t6\t5",
		].join("\n"),
	);
	assert.equal(
		await run(
			"SELECT a, b, c FROM (SELECT number * 5 % 4 AS a, number AS b FROM numbers(8)) AS l INNER JOIN (SELECT number * 7 % 3 AS a, number AS c FROM numbers(7)) AS r USING (a)",
			{ join_algorithm: "full_sorting_merge" },
		),
		[
			"0\t0\t0",
			"0\t4\t0",
			"0\t0\t3",
			"0\t4\t3",
			"0\t0\t6",
			"0\t4\t6",
			"1\t1\t1",
			"1\t5\t1",
			"1\t1\t4",
			"1\t5\t4",
			"2\t2\t2",
			"2\t6\t2",
			"2\t2\t5",
			"2\t6\t5",
		].join("\n"),
	);
	assert.equal(
		await run(
			"SELECT a, b, c FROM (SELECT number * 5 % 4 AS a, number AS b FROM numbers(8)) AS l FULL JOIN (SELECT number * 7 % 5 AS a, number AS c FROM numbers(7)) AS r USING (a)",
			{ join_algorithm: "full_sorting_merge", max_block_size: "3" },
		),
		[
			"0\t0\t0",
			"0\t4\t0",
			"0\t0\t5",
			"0\t4\t5",
			"1\t1\t3",
			"1\t5\t3",
			"2\t2\t1",
			"2\t6\t1",
			"2\t2\t6",
			"2\t6\t6",
			"3\t3\t4",
			"3\t7\t4",
			"4\t0\t2",
		].join("\n"),
	);
	assert.equal(
		await run(
			"SELECT a, b, c FROM (SELECT number * 5 % 4 AS a, number AS b FROM numbers(8)) AS l INNER JOIN (SELECT number * 7 % 3 AS a, number AS c FROM numbers(7)) AS r USING (a)",
			{ join_algorithm: "auto", max_bytes_in_join: "100" },
		),
		[
			"0\t0\t0",
			"0\t4\t0",
			"0\t0\t3",
			"0\t4\t3",
			"0\t0\t6",
			"0\t4\t6",
			"1\t1\t1",
			"1\t5\t1",
			"1\t1\t4",
			"1\t5\t4",
			"2\t2\t2",
			"2\t6\t2",
			"2\t2\t5",
			"2\t6\t5",
		].join("\n"),
	);
});

test("limits of the right side", async () => {
	assert.equal(
		await run("SELECT count() FROM numbers(10) AS l INNER JOIN numbers(10) AS r USING (number)", { max_rows_in_join: "3" }),
		"Code: 191. DB::Exception: Limit for JOIN exceeded, max rows: 3.00, current rows: 10.00: While executing FillingRightJoinSide. (SET_SIZE_LIMIT_EXCEEDED)",
	);
	assert.equal(
		await run("SELECT count() FROM numbers(10) AS l INNER JOIN numbers(10) AS r USING (number)", {
			max_rows_in_join: "3",
			join_overflow_mode: "break",
			max_block_size: "2",
		}),
		"4",
	);
});

test("a condition that never holds", async () => {
	const joined = (kind: string, condition: string): Promise<string> =>
		run(
			`SELECT a, b FROM (SELECT number AS a FROM numbers(2)) AS l ${kind} JOIN (SELECT number AS b FROM numbers(2)) AS r ON ${condition}`,
		);
	assert.equal(await joined("INNER", "1 = 2"), "");
	assert.equal(await joined("FULL", "0"), "0\t0\n1\t0\n0\t0\n0\t1");
	assert.equal(await joined("ANY LEFT", "'a' = 'b'"), "0\t0\n1\t0");
	assert.equal(await joined("RIGHT ANTI", "null"), "0\t0\n0\t1");
});

test("totals of a side without them", async () => {
	const left = "(SELECT number AS n, count() FROM numbers(2) GROUP BY n WITH TOTALS) AS a";
	const right = "(SELECT 5 AS c, number + 1 AS d, number AS k FROM numbers(3)) AS b";
	assert.equal(await run(`SELECT n, c, d FROM ${left} LEFT JOIN ${right} ON n = k`), "0\t5\t1\n1\t5\t2\n\n0\t5\t0");
	assert.equal(await run(`SELECT n, c, d FROM ${left} JOIN (SELECT 5 AS c, 1 AS d, 1 AS k WHERE 0) AS b ON n = k`), "\n0\t5\t1");
});

test("the first rows of the left side are read for an empty right one", async () => {
	const joined = (bad: number): Promise<string> =>
		run(`SELECT n FROM (SELECT throw_if(number = ${bad}) AS n FROM numbers(200000)) AS l JOIN (SELECT 1 AS z WHERE 0) AS r ON n = z`);
	assert.match(await joined(0), /^Code: 395\. DB::Exception: Value passed to 'throw_if' function is non-zero/);
	assert.equal(await joined(150000), "");
});

test("conditions on both sides that are no pair of keys", async () => {
	const left = "(SELECT number::int32 AS n FROM numbers(5)) AS l";
	const joined = (condition: string): Promise<string> =>
		run(`SELECT n, k FROM ${left} JOIN (SELECT number::int32 AS k FROM numbers(5)) AS r ON n = k AND ${condition}`);
	const integers = "Code: 457. DB::Exception: Range join only supports integral range, but got";
	assert.equal(await joined("n - k > 1.5"), `${integers} float64. (BAD_QUERY_PARAMETER)`);
	assert.equal(await joined("n + k LIKE 'a'"), `${integers} string. (BAD_QUERY_PARAMETER)`);
	assert.equal(await joined("(n = k + 1 OR false)"), `${integers} bool. (BAD_QUERY_PARAMETER)`);
	assert.equal(
		await joined("n + k != 1"),
		"Code: 48. DB::Exception: Function plus is not supported in stream to stream join clause. (NOT_IMPLEMENTED)",
	);
	assert.equal(
		await joined("(n = k + 1 OR n = k)"),
		"Code: 403. DB::Exception: Unsupported JOIN ON conditions. Unexpected '(n = (k + 1)) OR (n = k)'. (INVALID_JOIN_ON_EXPRESSION)",
	);
});

test("kinds of joins that sorted streams do not have", async () => {
	const joined = (kind: string, settings: Readonly<Record<string, string>>): Promise<string> =>
		run(`SELECT 1 FROM numbers(1) AS l ${kind} JOIN numbers(1) AS r USING (number)`, { join_algorithm: "full_sorting_merge", ...settings });
	const error = (name: string) =>
		`Code: 48. DB::Exception: MergeJoinAlgorithm is not implemented for strictness ${name}. (NOT_IMPLEMENTED)`;
	assert.equal(await joined("ANY LEFT", { any_join_distinct_right_table_keys: "1" }), error("RightAny"));
	assert.equal(await joined("SEMI LEFT", {}), error("Semi"));
});

test("IN among the conditions of ON", async () => {
	const joined = (kind: string, condition: string): Promise<string> =>
		run(`SELECT l.n, r.n FROM (SELECT number AS n FROM numbers(4)) AS l ${kind} JOIN (SELECT number AS n FROM numbers(2, 5)) AS r
			ON l.n = r.n AND ${condition} ORDER BY l.n, r.n`);
	assert.equal(await joined("INNER", "r.n IN (3, 4)"), "3\t3");
	assert.equal(await joined("INNER", "1 IN (1)"), "2\t2\n3\t3");
	assert.equal(await joined("LEFT", "l.n IN (2, 3) AND r.n IN (3)"), "0\t0\n1\t0\n2\t0\n3\t3");
	assert.match(
		await joined("INNER", "r.n IN (SELECT 3)"),
		/^Code: 49\. DB::Exception: Not-ready Set is passed as the second argument for function 'in': while executing/,
	);
});

test("constants of ON stay constants after the join", async () => {
	const joined = (columns: string, rest = ""): Promise<string> =>
		run(`SELECT ${columns} FROM (SELECT number::int32 AS n FROM numbers(3)) AS l
			RIGHT JOIN (SELECT number::int32 AS k FROM numbers(5)) AS r ON n + 1 = k ${rest}`);
	assert.equal(await joined("n, k", "WHERE 1 ORDER BY k"), "0\t0\n0\t1\n1\t2\n2\t3\n0\t4");
	assert.equal(await joined("sum(1), count()"), "5\t5");
	assert.equal(await joined("1, k", "ORDER BY 1, k"), "1\t0\n1\t1\n1\t2\n1\t3\n1\t4");
});

test("types and sides of conditions of ON", async () => {
	const joined = (condition: string): Promise<string> =>
		run(
			`SELECT n, k FROM (SELECT number AS n FROM numbers(4)) AS l JOIN (SELECT number AS k FROM numbers(4)) AS r ON n = k AND ${condition}`,
		);
	assert.equal(
		await joined("n = NULL"),
		"Code: 403. DB::Exception: Expected logical expression in JOIN ON section, got unexpected column 'equals(n, NULL)' of type 'nothing'. (INVALID_JOIN_ON_EXPRESSION)",
	);
	assert.equal(await joined("1 IN (SELECT number FROM numbers(2))"), "Code: 457. DB::Exception: Bad range join. (BAD_QUERY_PARAMETER)");
});

test("totals of the right side when no row fulfils the condition", async () => {
	const right = "(SELECT 1 AS b, count() AS c FROM numbers(3) GROUP BY b WITH TOTALS)";
	assert.equal(await run(`SELECT a, c FROM (SELECT 1 AS a) AS l LEFT JOIN ${right} AS r ON a = b WHERE 1 = 2`), "\n0\t3");
});

test("a query that needs no rows reads only the sides of joins that have totals", async () => {
	const bad = "(SELECT throw_if(number = 0) AS a FROM numbers(1))";
	const right = "(SELECT 1 AS b, count() AS c FROM numbers(3) GROUP BY b WITH TOTALS)";
	assert.equal(await run(`SELECT a, c FROM ${bad} AS l LEFT JOIN ${right} AS r ON a = b LIMIT 0`), "\n0\t3");
	assert.equal(
		await run(`SELECT l.a, s.c FROM ${bad} AS l JOIN ${bad} AS r ON l.a = r.a LEFT JOIN ${right} AS s ON l.a = s.b LIMIT 0`),
		"\n0\t3",
	);
	assert.match(await run(`SELECT l.b, r.a FROM ${right} AS l JOIN ${bad} AS r ON l.b = r.a LIMIT 1`), /^Code: 395/);
	assert.match(await run(`SELECT l.b, r.a FROM ${right} AS l LEFT JOIN ${bad} AS r ON l.b = r.a WHERE has([2], 1)`), /^Code: 395/);
	assert.equal(await run(`SELECT l.a FROM (SELECT 1 AS a) AS l LEFT JOIN ${bad} AS r ON l.a = r.a WHERE has([2], 1)`), "");
	const badTotals = "(SELECT throw_if(number = 0) AS a FROM numbers(1) GROUP BY a WITH TOTALS)";
	const joined = `FROM (SELECT 1 AS a) AS l LEFT JOIN ${badTotals} AS r ON l.a = r.a`;
	assert.match(await run(`SELECT l.a ${joined} LIMIT 0`), /^Code: 395/);
	assert.match(await run(`SELECT a FROM (SELECT 1 AS a UNION ALL SELECT l.a ${joined}) LIMIT 0`), /^Code: 395/);
	assert.equal(await run(`SELECT count() ${joined} LIMIT 0`), "");
});

test("constants of both sides stay constants in all pairs of rows", async () => {
	const joined = (columns: string, kind = "CROSS JOIN", rest = ""): Promise<string> =>
		run(`SELECT ${columns} FROM (SELECT number AS a, 5 AS x FROM numbers(20)) AS l
			${kind} (SELECT number AS b, 1 AS c FROM numbers(3)) AS r ${rest}`);
	assert.equal(await joined("a, b", ",", "ORDER BY c, x LIMIT 4"), "0\t0\n0\t1\n0\t2\n1\t0");
	const structure = "dump_column_structure(c), dump_column_structure(x)";
	const constant = "const(size = 1, uint8(size = 1))";
	assert.equal(await joined(structure, "LEFT JOIN", "ON 1 LIMIT 1"), `uint8, ${constant}\tuint8, ${constant}`);
	assert.equal(await joined(structure, "INNER JOIN", "ON a = b LIMIT 1"), `uint8, uint8(size = 1)\tuint8, ${constant}`);
	assert.equal(await joined("c, x, count()", "CROSS JOIN", "WHERE b < 0 GROUP BY c, x"), "1\t5\t0");
});

test("chunks of a merge of sorted sides end where a key goes on behind the end of a chunk", async () => {
	const chunks = (kind: string, settings: Readonly<Record<string, string>> = {}): Promise<string> =>
		run(
			`SELECT size, group_array((a, b)) FROM (SELECT block_number() AS block, block_size() AS size, l.v AS a, r.v AS b
				FROM (SELECT int_div(number, 3) AS n, number AS v FROM numbers(7)) AS l
				${kind} JOIN (SELECT int_div(number, 2) * 2 AS n, number AS v FROM numbers(5)) AS r ON l.n = r.n) GROUP BY block, size ORDER BY block`,
			{ join_algorithm: "full_sorting_merge", max_threads: "1", ...settings },
		);
	assert.equal(await chunks("INNER"), "6\t[(0,0),(1,0),(2,0),(0,1),(1,1),(2,1)]\n2\t[(6,2),(6,3)]");
	assert.equal(await chunks("FULL"), "9\t[(0,0),(1,0),(2,0),(0,1),(1,1),(2,1),(3,0),(4,0),(5,0)]\n2\t[(6,2),(6,3)]\n1\t[(0,4)]");
	assert.equal(await chunks("INNER", { max_block_size: "2" }), "2\t[(0,0),(1,0)]\n2\t[(0,1),(1,1)]\n2\t[(2,0),(2,1)]\n2\t[(6,2),(6,3)]");
	assert.equal(await chunks("ANY LEFT"), "7\t[(0,0),(1,0),(2,0),(3,0),(4,0),(5,0),(6,2)]");
});

test("a merge of sorted sides leaves the keys of rows without a left side empty in chunks that overlap", async () => {
	const right = "(SELECT int_div(number, 2) * 5 AS n, number AS b FROM numbers(6))";
	assert.equal(
		await run(`SELECT n, a, b FROM (SELECT number * 3 AS n, 1 AS a FROM numbers(3)) AS l ANY RIGHT JOIN ${right} AS r USING (n)`, {
			join_algorithm: "full_sorting_merge",
		}),
		"0\t1\t0\n0\t1\t1\n5\t0\t2\n5\t0\t3\n10\t0\t4\n10\t0\t5",
	);
});

test("a chunk of which a join leaves nothing still has its constants", async () => {
	const left = "(SELECT 1 AS a, number AS b FROM numbers(3)) AS l";
	const right = "(SELECT number + 5 AS c FROM numbers(3)) AS r ON l.b = r.c";
	for (const [kind, expected] of [
		["INNER", "1"],
		["SEMI LEFT", "1"],
		["RIGHT", "0"],
		["SEMI RIGHT", ""],
	]) {
		assert.equal(await run(`SELECT a FROM ${left} ${kind} JOIN ${right} GROUP BY a`), expected, kind);
	}
	const grace = { join_algorithm: "grace_hash" };
	assert.equal(await run(`SELECT a FROM ${left} INNER JOIN ${right} GROUP BY a`, grace), "");
	assert.equal(
		await run(`SELECT a FROM ${left} INNER JOIN (SELECT number AS b FROM numbers(3)) AS r USING (b) WHERE r.b = 7 GROUP BY a`),
		"",
	);
	assert.equal(await run(`SELECT a FROM ${left} CROSS JOIN (SELECT number AS c FROM numbers(3)) AS r WHERE c = 7 GROUP BY a`), "1");
	// A lambda made before the join has no column without rows.
	assert.equal(
		await run(
			"SELECT 1 AS c FROM (SELECT range(number) AS a, number = 0 AS b FROM numbers(9)) AS l ANTI LEFT JOIN (SELECT 1) AS r ON 1 ARRAY JOIN array_map(x -> 1, l.a) AS e WHERE l.b LIMIT 1 BY c",
		),
		"",
	);
});

test("rows without a partner come in blocks of their own size", async () => {
	const query =
		"SELECT b FROM (SELECT 9 AS k, null::nullable(string) AS n FROM numbers(2)) AS l RIGHT JOIN (SELECT number % 3 AS k, number AS b FROM numbers(30)) AS r USING (k) ORDER BY n";
	const expected = (await run(query)).replaceAll("\n", " ");
	assert.equal(expected, "0 5 27 3 6 9 12 15 24 21 1 25 28 4 7 10 13 16 19 22 2 26 29 23 8 11 14 17 20 18");
	assert.equal((await run(query, { max_joined_block_size_rows: "3" })).replaceAll("\n", " "), expected);
});

test("rows of blocks that bring no new key are not lost", async () => {
	assert.equal(
		await run(
			"SELECT y, a FROM (SELECT number AS a FROM numbers(3)) AS l ANTI RIGHT JOIN (SELECT number % 5 AS a, number AS y FROM numbers(20)) AS r USING (a)",
			{ max_block_size: "6" },
		),
		"4\t4\n9\t4\n14\t4\n19\t4\n3\t3\n8\t3\n13\t3\n18\t3",
	);
});

test("numbers in a dictionary that can be null are found as numbers, and rows without a match come in their order", async () => {
	assert.equal(
		await run(
			"SELECT l.k, r.k, y FROM (SELECT 1::low_cardinality(nullable(uint16)) AS k) AS l RIGHT JOIN (SELECT (number * 1000 % 7001)::low_cardinality(nullable(uint16)) AS k, number AS y FROM numbers(9)) AS r ON l.k = r.k",
		),
		"0 0;999 8;1000 1;2000 2;3000 3;4000 4;5000 5;6000 6;7000 7".replaceAll(" ", "\t").replace(/^|;/g, (at) => `${at && "\n"}\\N\t`),
	);
});
