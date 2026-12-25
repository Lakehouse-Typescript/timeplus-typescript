import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "../system/support.ts";

test("max_temporary_columns", async () => {
	const client = new TestClient();
	const run = (most: number, sql: string) => client.run(`${sql} SETTINGS max_temporary_columns = ${most}`);
	const sum = "SELECT number, number + 1 FROM numbers(2)";
	assert.equal(await run(3, sum), "0\t1\n1\t2");
	const tooMany = (names: string, most = 2) =>
		`Code: 165. DB::Exception: Too many temporary columns: ${names}. Maximum: ${most}. (TOO_MANY_TEMPORARY_COLUMNS)`;
	assert.equal(await run(2, sum), tooMany("number, 1, plus(number, 1)"));
	assert.equal(
		await run(2, "SELECT a + 1, b * 2 FROM (SELECT number AS a, number + 5 AS b FROM numbers(3))"),
		tooMany("number, 5, plus(number, 5), a, b, 1, plus(a, 1), 2, multiply(b, 2)"),
	);
	assert.equal(await run(2, "SELECT array_map(x -> x + number, [1, 2]) FROM numbers(2)"), tooMany("x, number, plus(x, number)"));
	assert.match(await run(2, `EXPLAIN ${sum}`), /^Expression/);
});

test("max_temporary_non_const_columns", async () => {
	const client = new TestClient();
	const run = (most: number, sql: string) => client.run(`${sql} SETTINGS max_temporary_non_const_columns = ${most}`);
	assert.equal(await run(1, "SELECT 1, 2, 3"), "1\t2\t3");
	assert.equal(await run(3, "SELECT number, number + 1, number + 2 FROM numbers(1)"), "0\t1\t2");
	assert.equal(
		await run(2, "SELECT number, number + 1, number + 2 FROM numbers(2)"),
		"Code: 166. DB::Exception: Too many temporary non-const columns:\nnumber\nplus(number, 2)\nplus(number, 1). Maximum: 2: " +
			"while executing 'FUNCTION plus(number : 0, 2 :: 2) -> plus(number, 2) uint64 : 1'. (TOO_MANY_TEMPORARY_NON_CONST_COLUMNS)",
	);
});
