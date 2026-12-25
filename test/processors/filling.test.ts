import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./support.ts";

// All expected values come from Proton 3.0.33.

test("gaps between numbers", async () => {
	assert.equal(
		await run("SELECT number * 3 AS n, number AS v FROM numbers(3) ORDER BY n WITH FILL"),
		"0\t0\n1\t0\n2\t0\n3\t1\n4\t0\n5\t0\n6\t2",
	);
	assert.equal(await run("SELECT number * 3 AS n FROM numbers(3) ORDER BY n DESC WITH FILL FROM 8 TO 0 STEP -2"), "8\n6\n4\n3\n2\n0");
	assert.equal(await run("SELECT number AS n FROM numbers(3) WHERE n > 5 ORDER BY n WITH FILL FROM 2 TO 5"), "2\n3\n4");
	assert.equal(
		await run("SELECT to_float64(number) AS n FROM numbers(3) ORDER BY n WITH FILL STEP 0.3"),
		"0\n0.3\n0.6\n0.8999999999999999\n1\n1.2\n1.5\n1.8\n2",
	);
	assert.equal(
		await run("SELECT if(number = 1, null, number * 3) AS n FROM numbers(4) ORDER BY n NULLS FIRST WITH FILL FROM 0 TO 5"),
		"1\n2\n3\n4\n\\N\n0\n4\n6\n9",
	);
	assert.equal(
		await run("SELECT number * 4 AS n FROM numbers(4) ORDER BY n WITH FILL TO 14 STEP 3", { max_block_size: "2" }),
		"0\n3\n4\n6\n8\n9\n12",
	);
});

test("gaps between dates and times", async () => {
	assert.equal(
		await run("SELECT to_date('2020-01-31') + number * 60 AS d FROM numbers(2) ORDER BY d WITH FILL STEP INTERVAL 1 MONTH"),
		"2020-01-31\n2020-02-29\n2020-03-29\n2020-03-31",
	);
	assert.equal(
		await run(
			"SELECT to_datetime64('2020-03-29 00:30:00.5', 1, 'Europe/Berlin') + number * 10000 AS t FROM numbers(2) ORDER BY t WITH FILL STEP INTERVAL 1 HOUR",
		),
		["2020-03-29 00:30:00.5", "2020-03-29 01:30:00.5", "2020-03-29 03:30:00.5", "2020-03-29 04:16:40.5"].join("\n"),
	);
	assert.equal(
		await run("SELECT to_datetime(number * 1000, 'UTC') AS t FROM numbers(2) ORDER BY t WITH FILL STEP 400"),
		["1970-01-01 00:00:00", "1970-01-01 00:06:40", "1970-01-01 00:13:20", "1970-01-01 00:16:40"].join("\n"),
	);
	assert.equal(
		await run("SELECT to_date(number) AS d FROM numbers(2) ORDER BY d WITH FILL STEP INTERVAL 3 HOUR"),
		"Code: 475. DB::Exception: Value of step is to low (10800 seconds). Must be >= 1 day. (INVALID_WITH_FILL_EXPRESSION)",
	);
	assert.equal(
		await run("SELECT to_date(number) AS d FROM numbers(2) ORDER BY d WITH FILL FROM to_date(0) TO to_date(9) STEP INTERVAL 1 DAY"),
		["1970-01-01", "1970-01-02", "1970-01-03", "1970-01-04", "1970-01-05", "1970-01-06", "1970-01-07", "1970-01-08", "1970-01-09"].join(
			"\n",
		),
	);
});

test("several columns and groups", async () => {
	assert.equal(
		await run("SELECT number AS a, number * 2 AS b FROM numbers(3) ORDER BY a WITH FILL, b WITH FILL FROM 1 TO 4"),
		"0\t0\n0\t1\n0\t2\n0\t3\n1\t1\n1\t2\n1\t3\n2\t1\n2\t2\n2\t3\n2\t4",
	);
	assert.equal(
		await run("SELECT number % 2 AS k, number AS n, 'x' AS s FROM numbers(5) ORDER BY k, n WITH FILL TO 5"),
		"0\t0\tx\n0\t1\t\n0\t2\tx\n0\t3\t\n0\t4\tx\n1\t1\tx\n1\t2\t\n1\t3\tx\n1\t4",
	);
	assert.equal(
		await run("SELECT number % 2 AS k, number AS n FROM numbers(5) ORDER BY k, n WITH FILL TO 5", { use_with_fill_by_sorting_prefix: "0" }),
		"0\t0\n0\t1\n0\t2\n0\t3\n0\t4\n1\t1\n1\t3\n0\t4",
	);
	assert.equal(
		await run(
			"SELECT number % 2 AS k, number * 2 AS n, number AS v FROM numbers(4) ORDER BY k, n WITH FILL FROM 1 INTERPOLATE (v AS v + 10)",
			{ max_block_size: "1" },
		),
		["0\t0\t0", "0\t1\t10", "0\t2\t20", "0\t3\t30", "0\t4\t2", "1\t1\t12", "1\t2\t1", "1\t3\t11", "1\t4\t21", "1\t5\t31", "1\t6\t3"].join(
			"\n",
		),
	);
});

test("staleness", async () => {
	assert.equal(await run("SELECT number * 5 AS n FROM numbers(3) ORDER BY n WITH FILL STALENESS 3"), "0\n1\n2\n5\n6\n7\n10\n11\n12");
	assert.equal(await run("SELECT number AS n FROM numbers(4) ORDER BY n DESC WITH FILL STALENESS -1"), "3\n2\n1\n2\n1\n0");
	assert.equal(
		await run("SELECT number * 5 AS n FROM numbers(3) ORDER BY n WITH FILL FROM 1 STALENESS 3"),
		"Code: 475. DB::Exception: WITH FILL STALENESS cannot be used together with WITH FILL FROM. (INVALID_WITH_FILL_EXPRESSION)",
	);
});

test("interpolated columns", async () => {
	assert.equal(
		await run("SELECT number * 3 AS n, number AS v, 'a' AS s FROM numbers(3) ORDER BY n WITH FILL INTERPOLATE (v AS v * 2 + 1, s)"),
		"0\t0\ta\n1\t1\ta\n2\t3\ta\n3\t1\ta\n4\t3\ta\n5\t7\ta\n6\t2\ta",
	);
	assert.equal(
		await run("SELECT number * 3 AS n, number AS v, 'a' AS s FROM numbers(2) ORDER BY n WITH FILL FROM 0 TO 6 INTERPOLATE"),
		"Code: 475. DB::Exception: Column 'multiply(number, 3)' is participating in ORDER BY ... WITH FILL expression and can't be INTERPOLATE output. (INVALID_WITH_FILL_EXPRESSION)",
	);
	assert.equal(
		await run("SELECT number * 3 AS n, number AS v FROM numbers(2) ORDER BY n WITH FILL INTERPOLATE (n AS 1)"),
		"Code: 475. DB::Exception: Column 'multiply(number, 3)' is participating in ORDER BY ... WITH FILL expression and can't be INTERPOLATE output. (INVALID_WITH_FILL_EXPRESSION)",
	);
});

test("types that do not fit", async () => {
	assert.equal(
		await run("SELECT number AS n FROM numbers(3) ORDER BY n WITH FILL STEP 0.5"),
		"Code: 475. DB::Exception: Incompatible types of WITH FILL expression values with column type uint64. (INVALID_WITH_FILL_EXPRESSION)",
	);
	assert.equal(
		await run("SELECT number AS n FROM numbers(3) ORDER BY n WITH FILL FROM -5"),
		"Code: 475. DB::Exception: WITH FILL bound values cannot be negative for unsigned type uint64. (INVALID_WITH_FILL_EXPRESSION)",
	);
	assert.equal(
		await run("SELECT cast('1', 'low_cardinality(nullable(string))') AS n FROM numbers(3) ORDER BY n WITH FILL FROM 0"),
		"Code: 475. DB::Exception: Incompatible types of WITH FILL expression values with column type low_cardinality(nullable(string)). (INVALID_WITH_FILL_EXPRESSION)",
	);
	assert.equal(
		await run("SELECT to_string(number) AS n FROM numbers(3) ORDER BY n WITH FILL"),
		"Code: 475. DB::Exception: Incompatible types of WITH FILL expression values with column type string. (INVALID_WITH_FILL_EXPRESSION)",
	);
	assert.equal(
		await run("SELECT to_date(number) AS n FROM numbers(3) ORDER BY n WITH FILL FROM to_datetime(0)"),
		"Code: 475. DB::Exception: Incompatible types of WITH FILL expression values with column type date. (INVALID_WITH_FILL_EXPRESSION)",
	);
	assert.equal(
		await run("SELECT number AS n FROM numbers(3) ORDER BY n WITH FILL STEP INTERVAL 1 DAY"),
		"Code: 475. DB::Exception: STEP of Interval type can be used only with Date/DateTime types, but got uint64. (INVALID_WITH_FILL_EXPRESSION)",
	);
	assert.equal(
		await run("SELECT number AS a, a AS b FROM numbers(3) ORDER BY a, b WITH FILL"),
		"Code: 475. DB::Exception: ORDER BY containing the same expression with and without WITH FILL modifier is not supported. (INVALID_WITH_FILL_EXPRESSION)",
	);
});

test("too many rows for the time", async () => {
	const error = await run("SELECT count() FROM (SELECT 1 AS a ORDER BY a WITH FILL TO 3000000000)", { max_execution_time: "1" });
	assert.match(error, /^Code: 159\. DB::Exception: Timeout exceeded: elapsed 1\.\d+ seconds, maximum: 1\. \(TIMEOUT_EXCEEDED\)$/);
});
