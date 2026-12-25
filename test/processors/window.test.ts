import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./support.ts";

// All expected values come from Proton 3.0.33.

test("numbers of rows and places in the order", async () => {
	assert.equal(
		await run(
			"SELECT number, row_number() OVER w, rank() OVER w, dense_rank() OVER w FROM numbers(7) WINDOW w AS (PARTITION BY number % 2 ORDER BY int_div(number, 4)) ORDER BY number",
			{ max_block_size: "3" },
		),
		"0\t1\t1\t1\n1\t1\t1\t1\n2\t2\t1\t1\n3\t2\t1\t1\n4\t3\t3\t2\n5\t3\t3\t2\n6\t4\t3\t2",
	);
	assert.equal(await run("SELECT group_array(r) FROM (SELECT rank() OVER () AS r FROM numbers(3))"), "[1,1,1]");
	assert.equal(
		await run("SELECT row_number() FROM numbers(3)"),
		"Code: 36. DB::Exception: The function 'row_number' can only be used as a window function, not as an aggregate function: While executing AggregatingTransform. (BAD_ARGUMENTS)",
	);
});

test("counting rows gives the same with and without frames", async () => {
	const keys = "FROM (SELECT number, int_div(number, 37) % 5 AS p, int_div(number, 3) % 7 AS o FROM numbers(500))";
	for (const window of [
		"PARTITION BY p ORDER BY o",
		"PARTITION BY p",
		"ORDER BY o",
		"PARTITION BY p ORDER BY o ROWS UNBOUNDED PRECEDING",
		"",
	]) {
		const counts = `row_number() OVER (${window}) AS a, rank() OVER (${window}) AS b, dense_rank() OVER (${window}) AS c`;
		// another function in the window, for which each row gets a frame
		const query = (rest: string) => `SELECT p, o, number, a, b, c FROM (SELECT p, o, number, ${counts}${rest} ${keys}) ORDER BY number`;
		const settings = { max_block_size: "64" };
		const expected = await run(query(`, max(number) OVER (${window}) AS d`), settings);
		assert.equal(expected.split("\n").length, 500);
		assert.equal(await run(query(""), settings), expected, window);
	}
});

test("sums from the start of the partition on give the same with and without frames", async () => {
	const keys = `FROM (SELECT number, int_div(number, 37) % 5 AS p, int_div(number, 23) % 7 AS o, to_int64(int_hash64(number)) AS i, to_int8(number % 251) AS j,
		int_hash64(number) AS u, sin(number) * exp2(number % 40) AS f, to_float32(number / 7) AS g FROM numbers(700))`;
	for (const window of [
		"PARTITION BY p ORDER BY o",
		"PARTITION BY p",
		"ORDER BY o",
		"ORDER BY number ROWS UNBOUNDED PRECEDING",
		"PARTITION BY p ORDER BY o, number ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING",
		"PARTITION BY p ORDER BY o RANGE BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING",
		"",
	]) {
		const calls = [
			"sum(i)",
			"sum(j)",
			"sum(u)",
			"sum(f)",
			"sum(g)",
			"sum(to_uint32(u))",
			"count()",
			"count(f)",
			"rank()",
			"sum_with_overflow(i)",
		];
		const sums = calls.map((call, i) => `${call} OVER (${window}) AS r${i}`).join(", ");
		const names = calls.map((_, i) => `r${i}`).join(", ");
		// another function in the window, for which each row gets a frame
		const query = (rest: string) => `SELECT p, o, number, ${names} FROM (SELECT p, o, number, ${sums}${rest} ${keys}) ORDER BY number`;
		for (const size of ["64", "1000"]) {
			const settings = { max_block_size: size };
			const expected = await run(query(`, max(i) OVER (${window}) AS d`), settings);
			assert.equal(expected.split("\n").length, 700, expected.slice(0, 300));
			assert.equal(await run(query(""), settings), expected, window);
		}
	}
});

test("frames of rows", async () => {
	assert.equal(
		await run(
			"SELECT number, sum(number) OVER (ORDER BY number ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING), count() OVER (ORDER BY number ROWS BETWEEN 3 PRECEDING AND 2 PRECEDING), max(number) OVER (ORDER BY number ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING) FROM numbers(5)",
			{ max_block_size: "2" },
		),
		"0\t1\t0\t4\n1\t3\t0\t4\n2\t6\t1\t4\n3\t9\t2\t4\n4\t7\t2\t0",
	);
	assert.equal(
		await run("SELECT max(s), min(s) FROM (SELECT sum(number) OVER (ORDER BY number ROWS 100 PRECEDING) AS s FROM numbers(1000))"),
		"95849\t0",
	);
});

test("frames of ranges", async () => {
	assert.equal(
		await run(
			"SELECT number, count() OVER (ORDER BY number * number RANGE BETWEEN 3 PRECEDING AND 5 FOLLOWING), sum(number) OVER (ORDER BY int_div(number, 2)), min(number) OVER (ORDER BY number DESC RANGE 2 PRECEDING) FROM numbers(6) ORDER BY number",
			{ max_block_size: "2" },
		),
		"0\t3\t1\t0\n1\t3\t1\t1\n2\t3\t6\t2\n3\t1\t6\t3\n4\t1\t15\t4\n5\t1\t15\t5",
	);
	assert.equal(
		await run("SELECT count() OVER (ORDER BY to_float32(number / 10) RANGE BETWEEN 0.1 PRECEDING AND CURRENT ROW) AS c FROM numbers(5)"),
		"Code: 69. DB::Exception: Cannot convert value '0.1': it cannot be represented as float32. (ARGUMENT_OUT_OF_BOUND)",
	);
	assert.equal(
		await run(
			"SELECT count() OVER (ORDER BY to_uint64(18446744073709551610 + number) RANGE BETWEEN 2 PRECEDING AND 10 FOLLOWING) FROM numbers(4)",
		),
		"4\n4\n4\n3",
	);
	assert.equal(
		await run("SELECT sum(number) OVER (ORDER BY to_string(number) RANGE 1 PRECEDING) FROM numbers(3)"),
		"Code: 48. DB::Exception: The RANGE OFFSET frame for 'DB::ColumnString' ORDER BY column is not implemented. (NOT_IMPLEMENTED)",
	);
	assert.equal(
		await run("SELECT sum(number) OVER (ORDER BY number RANGE 1.5 PRECEDING) FROM numbers(3)"),
		"Code: 69. DB::Exception: Cannot convert value '1.5': it cannot be represented as uint64. (ARGUMENT_OUT_OF_BOUND)",
	);
});

test("values of other rows of the frame", async () => {
	assert.equal(
		await run(
			"SELECT number, lag_in_frame(number, 2, 77) OVER w, lead_in_frame(to_string(number)) OVER w, nth_value(number, 2) OVER w FROM numbers(5) WINDOW w AS (ORDER BY number ROWS BETWEEN UNBOUNDED PRECEDING AND 1 FOLLOWING)",
			{ max_block_size: "2" },
		),
		"0\t77\t1\t1\n1\t77\t2\t1\n2\t0\t3\t1\n3\t1\t4\t1\n4\t2\t\t1",
	);
	assert.equal(await run("SELECT lag_in_frame(to_float64(number), 1, 5) OVER () FROM numbers(2)"), "2.5e-323\n0");
	assert.equal(
		await run("SELECT lag_in_frame(number, -1) OVER () FROM numbers(3)"),
		"Code: 36. DB::Exception: The offset for function lag_in_frame must be in (0, 9223372036854775807], -1 given. (BAD_ARGUMENTS)",
	);
	assert.equal(
		await run("SELECT lag_in_frame(to_int8(number), 1, 300) OVER () FROM numbers(3)"),
		"Code: 36. DB::Exception: The supertype 'int32' for the argument type 'int8' and the default value type 'uint16' is not the same as the argument type. (BAD_ARGUMENTS)",
	);
	assert.equal(
		await run("SELECT nth_value(number, 1.5) OVER () FROM numbers(3)"),
		"Code: 36. DB::Exception: Offset must be an integer, 'float64' given. (BAD_ARGUMENTS)",
	);
});

test("sums that fade", async () => {
	assert.equal(
		await run(
			"SELECT exponential_time_decayed_sum(2)(number, number) OVER w, exponential_time_decayed_max(2)(number, number) OVER w, exponential_time_decayed_count(2)(number) OVER w, exponential_time_decayed_avg(2)(number, number) OVER w FROM numbers(4) WINDOW w AS (ORDER BY number)",
		),
		[
			"0\t0\t1\t0",
			"1\t1\t1.6065306597126334\t0.6224593312018546",
			"2.606530659712633\t2\t1.9744101008840758\t1.3201566678298062",
			"4.580940760596709\t3\t2.197540261032506\t2.084576488461864",
		].join("\n"),
	);
});

test("totals and states", async () => {
	assert.equal(
		await run("SELECT number % 2 AS k, sum(count()) OVER (ORDER BY k) FROM numbers(5) GROUP BY k WITH TOTALS ORDER BY k"),
		"0\t3\n1\t5\n\n0\t5",
	);
	assert.equal(
		await run("SELECT hex(sum_state(number) OVER (ORDER BY number)) FROM numbers(3)"),
		"0000000000000000\n0100000000000000\n0300000000000000",
	);
	assert.equal(await run("SELECT row_number() OVER () FROM numbers(3) WHERE number > 5"), "");
});

test("frames that no row can have", async () => {
	const of = (window: string): Promise<string> => run(`SELECT count() OVER (${window}) FROM numbers(2)`);
	const failed = (message: string): string => `Code: 36. DB::Exception: ${message}. (BAD_ARGUMENTS)`;
	assert.equal(
		await of("ROWS BETWEEN 2147483647 PRECEDING AND 1 FOLLOWING"),
		failed("Frame start offset for 'ROWS' frame must be a nonnegative 32-bit integer, '2147483647' of type 'UInt64' given"),
	);
	assert.equal(
		await of("ROWS BETWEEN 1 PRECEDING AND 'a' FOLLOWING"),
		failed("Frame end offset for 'ROWS' frame must be a nonnegative 32-bit integer, ''a'' of type 'String' given"),
	);
	assert.equal(
		await of("ROWS BETWEEN 1 PRECEDING AND 2 PRECEDING"),
		failed("Frame start offset 1 PRECEDING does not precede the frame end offset 2 PRECEDING"),
	);
	assert.equal(
		await of("ORDER BY number RANGE BETWEEN '1' PRECEDING AND 3 PRECEDING"),
		failed("Frame start offset 1 PRECEDING does not precede the frame end offset 3 PRECEDING"),
	);
	assert.equal(
		await of("ROWS BETWEEN 1 FOLLOWING AND CURRENT ROW"),
		failed("Window frame 'ROWS BETWEEN 1 FOLLOWING AND CURRENT ROW' is invalid"),
	);
	assert.equal(await of("RANGE 1 PRECEDING"), failed("The RANGE OFFSET window frame requires exactly one ORDER BY column, 0 given"));
	assert.equal(await of("ORDER BY number RANGE BETWEEN '3' PRECEDING AND 1 PRECEDING"), "0\n1");
});
