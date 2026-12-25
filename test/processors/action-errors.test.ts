import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./support.ts";

// All expected values come from Proton 3.0.33.

test("errors of functions name the call and its place among the actions", async () => {
	for (const [sql, expected] of [
		[
			"SELECT int_div(materialize(1), 0)",
			"Code: 153. DB::Exception: Division by zero: while executing 'FUNCTION int_div(materialize(1) :: 2, 0 :: 1) -> int_div(materialize(1), 0) uint8 : 0'. (ILLEGAL_DIVISION)",
		],
		[
			"SELECT a, if(a = 2, int_div(a, 0), 1) FROM values('a int', 2)",
			"Code: 153. DB::Exception: Division by zero: while executing 'FUNCTION int_div(a : 0, 0 :: 2) -> int_div(a, 0) int32 : 1'. (ILLEGAL_DIVISION)",
		],
		[
			"SELECT array_map(x -> int_div(1, x - a), [1, 2]) FROM values('a int', 1)",
			"Code: 153. DB::Exception: Division by zero: while executing 'FUNCTION int_div(1 :: 2, minus(x, a) :: 3) -> int_div(1, minus(x, a)) int8 : 1': while executing 'FUNCTION array_map(__lambda :: 3, [1, 2] :: 1) -> array_map(lambda(tuple_cast(x), int_div(1, minus(x, a))), [1, 2]) array(int8) : 2'. (ILLEGAL_DIVISION)",
		],
		[
			"SELECT sum(a) AS b FROM values('a int', 1, 2) HAVING int_div(b, b - 3) = 1",
			"Code: 153. DB::Exception: Division by zero: while executing 'FUNCTION int_div(sum(a) : 0, minus(sum(a), 3) :: 3) -> int_div(sum(a), minus(sum(a), 3)) int64 : 1'. (ILLEGAL_DIVISION)",
		],
		[
			"SELECT sleep(4) FROM values('a int', 1)",
			"Code: 160. DB::Exception: The maximum sleep time is 3 seconds. Requested: 4: while executing 'FUNCTION sleep(4 :: 0) -> sleep(4) uint8 : 1'. (TOO_SLOW)",
		],
		[
			"SELECT random_string(a) FROM values('a int', -1)",
			"Code: 131. DB::Exception: Too large string size in function random_string: while executing 'FUNCTION random_string(a :: 0) -> random_string(a) string : 1'. (TOO_LARGE_STRING_SIZE)",
		],
	] as const) {
		assert.equal(await run(sql), expected);
	}
});

test("errors that follow from constants come before the query runs, without a call", async () => {
	for (const [sql, expected] of [
		["SELECT random_string(-1)", "Code: 131. DB::Exception: Too large string size in function random_string. (TOO_LARGE_STRING_SIZE)"],
		[
			"SELECT repeat(materialize('a'), 10000000)",
			"Code: 131. DB::Exception: Too many times to repeat (10000000), maximum is: 1000000. (TOO_LARGE_STRING_SIZE)",
		],
		["SELECT bit_slice(materialize('Hello'), 0)", "Code: 135. DB::Exception: Indices in strings are 1-based. (ZERO_ARRAY_OR_TUPLE_INDEX)"],
		["SELECT multi_match_any(materialize('a'), ['(']) FROM numbers(0)", ""],
	] as const) {
		assert.equal(await run(sql), expected);
	}
});
