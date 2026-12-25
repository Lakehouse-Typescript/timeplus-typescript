import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { ColumnLate } from "../../src/columns/index.ts";
import { types } from "../../src/types/index.ts";
import { run } from "./support.ts";

// Texts that a sort with a LIMIT throws away are never put together.

test("a late column gives the rows that the usual one would", () => {
	const source = types.string.columnOf(["b", "a", "", "dd", "c"]);
	const late = new ColumnLate(source, Uint32Array.of(3, 0, 0, 2, 1));
	const usual = late.full();
	assert.deepEqual(usual.toArray(), ["dd", "b", "b", "", "a"]);
	assert.deepEqual(late.toArray(), usual.toArray());
	assert.equal(late.size, 5);
	assert.deepEqual(late.slice(1, 4).toArray(), ["b", "b", ""]);
	assert.deepEqual(late.filter(Uint8Array.of(1, 0, 1, 0, 5), 3).toArray(), ["dd", "b", "a"]);
	assert.deepEqual(late.gather(Int32Array.of(4, -1, 0)).toArray(), ["a", "", "dd"]);
	assert.equal(late.isDefaultAt(3), true);
	for (let a = 0; a < 5; a++) {
		for (let b = 0; b < 5; b++) {
			const expected = Math.sign(usual.compare(a, usual, b, 1));
			assert.deepEqual([late.compare(a, late, b, 1), late.compare(a, usual, b, 1)].map(Math.sign), [expected, expected]);
		}
	}
});

const made = mock.method(ColumnLate.prototype, "gather");
const whole = mock.method(ColumnLate.prototype, "full");
const settings = { max_block_size: "900" };
const from =
	"FROM (SELECT number AS n, concat('text ', to_string(n * 7919 % 6007)) AS s, to_int32(n % 17) AS i, concat('k', to_string(n % 4)) AS k FROM numbers(20000))";

/** Rows, and what became of late columns: those of which some rows were taken, and those that were needed after all. */
async function ask(sql: string, more: Record<string, string> = {}): Promise<{ rows: string; isLate: boolean; isWhole: boolean }> {
	made.mock.resetCalls();
	whole.mock.resetCalls();
	const rows = await run(sql, { ...settings, ...more });
	return { rows, isLate: made.mock.callCount() > 0, isWhole: whole.mock.callCount() > 0 };
}

test("groups with texts as keys are the same with a LIMIT", async () => {
	for (const [select, group, order] of [
		["s, count() AS c, sum(n)", "s", "c DESC LIMIT 10"],
		["s, count() AS c, sum(n) AS m", "s", "m LIMIT 1000"],
		["s, max(n) AS m", "s", "m DESC LIMIT 5, 20"],
		["concat(s, '!') AS t, s, max(n) AS m", "s", "m DESC LIMIT 7"],
		["s AS other, k, max(n) AS m", "s, k", "m DESC LIMIT 7"],
		["s, i, count() AS c", "s, i", "i DESC, s LIMIT 7"],
		["s, i, k, count() AS c", "s, i, k", "i, s DESC, k LIMIT 50"],
		["s, i, k, count() AS c", "s, i, k", "i, s DESC LIMIT 50"],
		["s, i, k, count() AS c", "s, i, k", "i, s LIMIT 50"],
		["s, count() AS c", "s HAVING c > 3", "c LIMIT 30"],
		["s, count() AS c, any(i)", "s HAVING length(s) = 6", "c LIMIT 30"],
		["s, count() AS c", "s HAVING s > 'text 5'", "c DESC LIMIT 30"],
		["k, count() AS c", "k", "c LIMIT 1000"],
		["s, avg(n) AS a, 1 AS one", "s", "one, a LIMIT 3"],
		["s, max(n) AS m", "s", "m LIMIT 2 BY m % 2 LIMIT 10"],
	]) {
		const sql = `SELECT ${select} ${from} GROUP BY ${group} ORDER BY ${order}`;
		const { rows } = await ask(sql);
		// With a limit for the sort it gets the usual columns.
		const usual = await ask(sql, { max_rows_to_sort: "1000000" });
		assert.equal(rows, usual.rows, order);
		assert.ok(rows.length > 0);
		assert.deepEqual([usual.isLate, usual.isWhole], [false, false]);
	}
});

test("texts are late where most of them are not wanted", async () => {
	for (const [sql, isLate, isWhole] of [
		[`SELECT s, max(n) AS m ${from} GROUP BY s ORDER BY m DESC LIMIT 10`, true, false],
		[`SELECT s AS t, max(n) + 1 AS m ${from} GROUP BY s ORDER BY m DESC LIMIT 10`, true, false],
		// Equal rows are found only with the first way of looking for the first rows.
		[`SELECT s, i, max(n) AS m ${from} GROUP BY s, i ORDER BY m, s LIMIT 10`, true, false],
		[`SELECT s, count() AS c ${from} GROUP BY s ORDER BY c LIMIT 10`, true, false],
		[`SELECT s, max(n) AS m ${from} GROUP BY s ORDER BY m LIMIT 1001`, false, false],
		[`SELECT s, max(n) AS m ${from} GROUP BY s ORDER BY m`, false, false],
		[`SELECT s, max(n) AS m ${from} GROUP BY s LIMIT 10`, false, false],
		[`SELECT s, i, max(n) AS m ${from} GROUP BY s, i ORDER BY s LIMIT 10`, false, false],
		[`SELECT s, i, max(n) AS m ${from} GROUP BY s, i ORDER BY i, s COLLATE 'en' LIMIT 10`, false, false],
		[`SELECT s, max(n) AS m ${from} GROUP BY s WITH TOTALS ORDER BY m LIMIT 10`, false, false],
		[`SELECT s, max(n) AS m ${from} GROUP BY s ORDER BY length(s), m LIMIT 10`, false, false],
		[`SELECT s, max(n) AS m ${from} GROUP BY s ORDER BY m LIMIT 10 SETTINGS max_bytes_before_external_sort = 100000000`, false, false],
	] as const) {
		const found = await ask(sql);
		assert.doesNotMatch(found.rows, /Exception/);
		assert.deepEqual([found.isLate, found.isWhole], [isLate, isWhole], sql);
	}
});
