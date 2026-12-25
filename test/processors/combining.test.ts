import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./support.ts";

// All expected values come from Proton 3.0.33.

test("inputs of a union take turns", async () => {
	assert.equal(
		await run("SELECT number FROM numbers(5) UNION ALL SELECT number + 10 FROM numbers(5)", { max_block_size: "2" }),
		"0\n1\n2\n3\n10\n11\n4\n12\n13\n14",
	);
	assert.equal(
		await run("SELECT number FROM numbers(2) UNION ALL SELECT number + 10 FROM numbers(5) UNION ALL SELECT 20", { max_block_size: "2" }),
		"0\n1\n10\n11\n20\n12\n13\n14",
	);
	assert.equal(
		await run("SELECT number % 3 AS n FROM numbers(5) UNION DISTINCT SELECT number + 1 FROM numbers(5)", { max_block_size: "2" }),
		"0\n1\n2\n3\n4\n5",
	);
	assert.equal(await run("SELECT 1 AS a UNION ALL SELECT -1::int32 UNION ALL SELECT null"), "1\n-1\n\\N");
});

test("rows that both inputs have, or only the first", async () => {
	assert.equal(await run("SELECT number % 4 AS n FROM numbers(8) INTERSECT SELECT number FROM numbers(1, 2)"), "1\n2\n1\n2");
	assert.equal(await run("SELECT number % 4 AS n FROM numbers(8) EXCEPT SELECT number FROM numbers(1, 2)"), "0\n3\n0\n3");
	assert.equal(await run("SELECT if(number = 1, null, number) AS n FROM numbers(3) INTERSECT SELECT null"), "\\N");
	assert.equal(await run("SELECT 1 AS n EXCEPT SELECT 2"), "1");
	assert.equal(await run("SELECT 5 EXCEPT SELECT count() FROM numbers(3) GROUP BY 1 WITH TOTALS"), "5\n\n3");
});

test("distinct rows", async () => {
	assert.equal(await run("SELECT DISTINCT number % 3 FROM numbers(10)"), "0\n1\n2");
	assert.equal(
		await run("SELECT DISTINCT if(number % 2 = 0, null, number % 3) AS a, to_string(number % 2) FROM numbers(10)"),
		"\\N\t0\n1\t1\n0\t1\n2\t1",
	);
	assert.equal(await run("SELECT DISTINCT number / 0 FROM numbers(3)"), "nan\ninf");
	assert.equal(
		await run("SELECT DISTINCT number FROM numbers(3)", { max_rows_in_distinct: "2" }),
		"Code: 191. DB::Exception: Limit for DISTINCT exceeded, max rows: 2.00, current rows: 3.00. (SET_SIZE_LIMIT_EXCEEDED)",
	);
	assert.equal(await run("SELECT DISTINCT number % 5 AS n FROM numbers(100) LIMIT 2"), "0\n1");
	assert.equal(await run("SELECT DISTINCT if(number % 2 = 1, null, 7) FROM numbers(12)"), "7\n\\N");
});

test("extremes", async () => {
	assert.equal(
		await run("SELECT number % 7, to_string(number)::low_cardinality(string), if(number > 2, null, number) FROM numbers(3, 6)", {
			extremes: "1",
		}),
		"3\t3\t\\N\n4\t4\t\\N\n5\t5\t\\N\n6\t6\t\\N\n0\t7\t\\N\n1\t8\t\\N\n\n0\t3\t\\N\n6\t8\t\\N",
	);
	assert.equal(
		await run("SELECT if(number < 2, null, number) AS a, if(number < 2, nan, number) AS b, number AS c FROM numbers(5)", {
			extremes: "1",
			max_block_size: "2",
		}),
		"Code: 386. DB::Exception: There is no supertype for types UInt64, Float64 are incompatible, and a function or an expression cannot return those incompatible data types.  because some of them are integers and some are floating point, but there is no floating point type, that can exactly represent all required integers. (NO_COMMON_TYPE)",
	);
	assert.equal(await run("SELECT number FROM numbers(3) EXCEPT SELECT number + 2 FROM numbers(3)", { extremes: "1" }), "0\n1\n\n0\n4");
	assert.equal(await run("SELECT number FROM numbers(3) LIMIT 1", { extremes: "1" }), "0\n\n0\n0");
	assert.equal(await run("SELECT grouping(number) FROM numbers(3) GROUP BY number WITH ROLLUP", { extremes: "1" }), "0\n0\n0\n1\n\n0\n1");
});

test("extremes of EXCEPT", async () => {
	const nulls = "SELECT null_if(number, number) FROM numbers(2)";
	assert.equal(await run("SELECT 7 EXCEPT SELECT number FROM numbers(5)", { extremes: "1" }), "7\n\n0\n7");
	assert.equal(await run(`SELECT number::nullable(uint64) FROM numbers(3) EXCEPT ${nulls}`, { extremes: "1" }), "0\n1\n2\n\n\\N\n\\N");
	assert.equal(await run(`${nulls} EXCEPT SELECT number::nullable(uint64) FROM numbers(3)`, { extremes: "1" }), "\\N\n\\N\n\n0\n2");
});

test("arrays as rows", async () => {
	assert.equal(await run("SELECT number, x FROM numbers(3) ARRAY JOIN range(number) AS x"), "1\t0\n2\t0\n2\t1");
	assert.equal(await run("SELECT number, x FROM numbers(3) LEFT ARRAY JOIN range(number) AS x"), "0\t0\n1\t0\n2\t0\n2\t1");
	assert.equal(
		await run("SELECT number, x, i FROM numbers(3) ARRAY JOIN range(number) AS x, array_enumerate(range(number)) AS i"),
		"1\t0\t1\n2\t0\t1\n2\t1\t2",
	);
	assert.equal(
		await run("SELECT x, y FROM (SELECT [1, 2] AS a, [3] AS b) ARRAY JOIN a AS x, b AS y"),
		"Code: 190. DB::Exception: Sizes of ARRAY-JOIN-ed arrays do not match. (SIZES_OF_ARRAYS_DOESNT_MATCH)",
	);
	assert.equal(
		await run("SELECT x, y FROM (SELECT [1, 2] AS a, [3] AS b) ARRAY JOIN a AS x, b AS y", { enable_unaligned_array_join: "1" }),
		"1\t3\n2\t0",
	);
});

test("a column that is left out of the inputs of UNION DISTINCT", async () => {
	const scalar = "(SELECT any(1) FROM numbers(5))";
	assert.match(
		await run(`SELECT 1 FROM (SELECT (SELECT max('n') FROM numbers(3)), 1 AS u UNION DISTINCT SELECT 'b', ${scalar}) WHERE u`),
		/^Code: 10\. DB::Exception: Not found column u in block\. There are only columns: /,
	);
});
