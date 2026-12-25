import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./support.ts";

// All expected values come from Proton 3.0.33.

test("directions, nulls and nan", async () => {
	assert.equal(await run("SELECT if(number % 3 = 1, null, number) AS n FROM numbers(6) ORDER BY n"), "0\n2\n3\n5\n\\N\n\\N");
	assert.equal(await run("SELECT if(number % 3 = 1, null, number) AS n FROM numbers(6) ORDER BY n DESC"), "5\n3\n2\n0\n\\N\n\\N");
	assert.equal(await run("SELECT if(number % 3 = 1, null, number) AS n FROM numbers(6) ORDER BY n NULLS FIRST"), "\\N\n\\N\n0\n2\n3\n5");
	assert.equal(await run("SELECT if(number = 1, nan, number / 2) AS n FROM numbers(4) ORDER BY n DESC NULLS FIRST"), "nan\n1.5\n1\n0");
	assert.equal(await run("SELECT number % 2 AS a, number AS b FROM numbers(6) ORDER BY a DESC, b"), "1\t1\n1\t3\n1\t5\n0\t0\n0\t2\n0\t4");
	assert.equal(await run("SELECT (number % 2, -number::int8) AS t FROM numbers(4) ORDER BY t"), "(0,-2)\n(0,0)\n(1,-3)\n(1,-1)");
});

test("rows with equal keys", async () => {
	assert.equal(
		await run("SELECT number % 2 AS a, number FROM numbers(12) ORDER BY a", { max_block_size: "3" }),
		"0\t0\n0\t2\n0\t4\n0\t6\n0\t8\n0\t10\n1\t1\n1\t3\n1\t5\n1\t7\n1\t9\n1\t11",
	);
	assert.equal(
		await run("SELECT number % 2 = 0 AS a, number FROM numbers(12) ORDER BY a", { max_block_size: "3" }),
		[
			"false\t1",
			"false\t3",
			"false\t5",
			"false\t7",
			"false\t9",
			"false\t11",
			"true\t0",
			"true\t2",
			"true\t4",
			"true\t6",
			"true\t8",
			"true\t10",
		].join("\n"),
	);
	assert.equal(
		await run("SELECT (number % 2)::nullable(uint8) AS a, number FROM numbers(12) ORDER BY a", { max_block_size: "3" }),
		"0\t10\n0\t4\n0\t0\n0\t6\n0\t2\n0\t8\n1\t9\n1\t3\n1\t7\n1\t11\n1\t5\n1\t1",
	);
	assert.equal(
		await run("SELECT number % 2 AS a, 1 AS b, number FROM numbers(12) ORDER BY a, b", { max_block_size: "3" }),
		[
			"0\t1\t0",
			"0\t1\t2",
			"0\t1\t4",
			"0\t1\t6",
			"0\t1\t8",
			"0\t1\t10",
			"1\t1\t1",
			"1\t1\t3",
			"1\t1\t5",
			"1\t1\t7",
			"1\t1\t9",
			"1\t1\t11",
		].join("\n"),
	);
	assert.equal(
		await run("SELECT number % 3 AS a, number FROM numbers(40) ORDER BY a"),
		[
			"0\t39",
			"0\t15",
			"0\t36",
			"0\t3",
			"0\t33",
			"0\t30",
			"0\t6",
			"0\t27",
			"0\t24",
			"0\t9",
			"0\t21",
			"0\t0",
			"0\t12",
			"0\t18",
			"1\t10",
			"1\t7",
			"1\t16",
			"1\t37",
			"1\t13",
			"1\t19",
			"1\t34",
			"1\t1",
			"1\t22",
			"1\t4",
			"1\t28",
			"1\t25",
			"1\t31",
			"2\t26",
			"2\t8",
			"2\t29",
			"2\t5",
			"2\t20",
			"2\t32",
			"2\t23",
			"2\t11",
			"2\t35",
			"2\t2",
			"2\t17",
			"2\t38",
			"2\t14",
		].join("\n"),
	);
	assert.equal(
		await run(
			"SELECT sum(number * i) FROM (SELECT number, row_number() OVER () AS i FROM (SELECT number, number % 3 AS a FROM numbers(300) ORDER BY a))",
		),
		"7519850",
	);
	assert.equal(
		await run(
			"SELECT sum(number * i) FROM (SELECT number, row_number() OVER () AS i FROM (SELECT number, (number % 3)::decimal(38, 2) AS a, number % 2 AS b FROM numbers(3000) ORDER BY b, a))",
		),
		"7127122750",
	);
});

test("limits", async () => {
	assert.equal(await run("SELECT number % 4 AS a, number FROM numbers(20) ORDER BY a LIMIT 3"), "0\t4\n0\t8\n0\t16");
	assert.equal(await run("SELECT number % 4 AS a, number FROM numbers(20) ORDER BY a LIMIT 2, 3"), "0\t12\n0\t8\n0\t4");
	assert.equal(await run("SELECT number % 4 AS a FROM numbers(20) ORDER BY a LIMIT 3 WITH TIES"), "0\n0\n0\n0\n0");
	assert.equal(await run("SELECT number % 4 AS a, number FROM numbers(20) ORDER BY a, number LIMIT 1 BY a"), "0\t0\n1\t1\n2\t2\n3\t3");
	assert.equal(
		await run("SELECT number % 4 AS a, number FROM numbers(20) ORDER BY a, number LIMIT 1, 2 BY a LIMIT 5"),
		"0\t4\n0\t8\n1\t5\n1\t9\n2\t6",
	);
	assert.equal(await run("SELECT number FROM numbers(10) LIMIT 5", { limit: "2", offset: "1" }), "1\n2");
	assert.equal(
		await run("SELECT number FROM numbers(10)", { max_result_rows: "5" }),
		"Code: 396. DB::Exception: Limit for result exceeded, max rows: 5.00, current rows: 10.00. (TOO_MANY_ROWS_OR_BYTES)",
	);
	assert.equal(
		await run("SELECT number FROM numbers(10)", { max_result_rows: "5", result_overflow_mode: "break", max_block_size: "3" }),
		"0\n1\n2\n3\n4\n5",
	);
	assert.equal(
		await run("SELECT number FROM numbers(10) ORDER BY number", { max_rows_to_sort: "5" }),
		"Code: 396. DB::Exception: Limit for result exceeded, max rows: 5.00, current rows: 10.00. (TOO_MANY_ROWS_OR_BYTES)",
	);
	assert.equal(
		await run("SELECT number FROM numbers(10)", { max_rows_to_read: "5" }),
		"Code: 158. DB::Exception: Limit for rows (controlled by 'max_rows_to_read' setting) exceeded, max rows: 5.00, current rows: 10.00. (TOO_MANY_ROWS)",
	);
});

// This build of Proton has no ICU, so the expected values are those of its tests for collations.
test("collations", async () => {
	const russian = "SELECT array_join(['а', 'я', 'ё', 'А', 'Я', 'Ё']) AS x ORDER BY x";
	assert.equal(await run(russian), "Ё\nА\nЯ\nа\nя\nё");
	assert.equal(await run(`${russian} COLLATE 'ru'`), "а\nА\nё\nЁ\nя\nЯ");
	assert.equal(await run("SELECT array_join(['F', 'z', 'J', 'Ñ']) AS x ORDER BY x COLLATE 'es'"), "F\nJ\nÑ\nz");
	assert.equal(
		await run("SELECT array_join(['Ё', 'ё', 'а', null, 'А', 'я'])::low_cardinality(nullable(string)) AS s ORDER BY s DESC COLLATE 'ru'"),
		"я\nЁ\nё\nА\nа\n\\N",
	);
	assert.equal(await run("SELECT array_join([['я', 'а'], ['Я'], ['ё', 'я']]) AS s ORDER BY s COLLATE 'ru'"), "['ё','я']\n['я','а']\n['Я']");
	assert.match(await run("SELECT '' AS x ORDER BY x COLLATE 'qq'"), /^Code: 186/);
});

test("blocks of merged streams", async () => {
	const all = "SELECT x, block_size(), row_number_in_block() FROM (SELECT x FROM";
	assert.equal(
		await run(
			`${all} (SELECT number AS x FROM numbers(5) UNION ALL SELECT number * 2 FROM numbers(5, 3) UNION ALL SELECT number FROM numbers(3)) ORDER BY x)`,
		),
		"0\t8\t0\n0\t8\t1\n1\t8\t2\n1\t8\t3\n2\t8\t4\n2\t8\t5\n3\t8\t6\n4\t8\t7\n10\t3\t0\n12\t3\t1\n14\t3\t2",
	);
	assert.equal(await run(`${all} (SELECT 1 AS x UNION ALL SELECT 3 UNION ALL SELECT 2) ORDER BY x)`), "1\t1\t0\n2\t1\t0\n3\t1\t0");
});

test("a constant key changes the order of equal rows", async () => {
	const rows = async (order: string): Promise<string> =>
		(await run(`SELECT number FROM (SELECT 1 AS x, number FROM numbers(12)) ORDER BY ${order}`)).replaceAll("\n", " ");
	assert.equal(await rows("if(number < 6, null, number % 2) DESC"), "7 9 11 6 8 10 0 2 4 1 3 5");
	assert.equal(await rows("if(number < 6, null, number % 2) DESC, 1"), "7 9 11 6 8 10 0 1 2 3 4 5");
	assert.equal(await rows("x + 1 LIMIT 3"), "0 1 2");
	assert.equal(await rows("number + null"), "0 1 2 3 4 5 6 7 8 9 10 11");
	assert.equal(await rows("materialize(null) LIMIT 3"), "0 1 2");
});

test("a condition that all rows fulfil makes a constant key", async () => {
	const sorted = (key: string): Promise<string> =>
		run(`SELECT group_array(n) FROM (SELECT number AS n FROM numbers(10) WHERE n != 5 ORDER BY ${key})`, { max_block_size: "4" });
	assert.equal(await sorted("if(n != 5, null, 2)"), "[0,1,2,3,4,6,7,8,9]");
	assert.equal(await sorted("if(n < 50, null, 2)"), "[4,0,6,1,7,2,8,3,9]");
	assert.equal(await sorted("(n != 5, 'a')"), "[0,1,2,3,4,6,7,8,9]");
	assert.equal(await sorted("(n < 50, 'a')"), "[4,0,6,1,7,2,8,3,9]");
});

test("lambdas among the columns", async () => {
	const joined = "(SELECT number AS n FROM numbers(6)) LEFT ARRAY JOIN array_sort(x -> x + n, [2, 1]) AS e";
	assert.equal(
		await run(`SELECT n, e FROM ${joined} ORDER BY n % 3, n, e LIMIT 1 BY n`, { max_block_size: "4" }),
		"0\t1\n3\t1\n1\t1\n4\t1\n2\t1\n5\t1",
	);
});

test("a key that is constant only when it runs", async () => {
	const sorted = (key: string): Promise<string> =>
		run(`SELECT group_array(number) FROM (SELECT number FROM numbers(4) GROUP BY number WITH ROLLUP ORDER BY ${key})`);
	assert.equal(await sorted("if(true, [1], [number])"), "[0,3,2,1,0]");
	assert.equal(await sorted("NULL + number"), "[0,3,2,1,0]");
	assert.equal(await sorted("[number * 0]"), "[0,0,3,2,1]");
	assert.equal(await sorted("if(number > 1, [1], [1])"), "[0,3,2,1,0]");
	const first = (key: string): Promise<string> => run(`SELECT number FROM numbers(12) ORDER BY ${key} DESC LIMIT 3`);
	assert.equal(await first("multi_if(1, 5, number)"), "0\n1\n2");
	assert.equal(await first("multi_if(number >= 0, 5, 7)"), "6\n7\n8");
	assert.equal(await first("multi_if(number >= 0, 'a', number > 3, 'b', 'c')"), "6\n7\n8");
});

test("equal rows of a remainder that is always zero", async () => {
	const rows = (await run("SELECT number FROM numbers(200) ORDER BY number % 1")).split("\n");
	assert.deepEqual(rows.slice(0, 5), ["100", "151", "51", "52", "4"]);
});
