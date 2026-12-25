import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { Aggregator } from "../../src/processors/aggregator.ts";
import { run } from "./support.ts";

// Groups come as they were made if a sort after them decides about the order of all rows.

const asMade = mock.method(Aggregator.prototype, "blocksAsMade");
const cut = { max_block_size: "700" };
const from =
	"FROM (SELECT number AS n, to_string(n * 7919 % 5003) AS s, to_int32(n % 17) AS i, if(n % 5 = 0, null, n % 90) AS o FROM numbers(20000))";

/** Rows, and whether the groups came as they were made. */
async function ask(sql: string, settings: Record<string, string> = cut): Promise<{ rows: string; isAnyOrder: boolean }> {
	const before = asMade.mock.callCount();
	const rows = await run(sql, settings);
	return { rows, isAnyOrder: asMade.mock.callCount() > before };
}

test("the answer is the same", async () => {
	for (const [select, group, order] of [
		["s, count() AS c, sum(n), min(o), any(i)", "s", "c DESC, s LIMIT 10"],
		["s, count() AS c, sum(n)", "s", "s DESC LIMIT 25"],
		["s, i, max(n) AS m", "s, i", "i, m DESC, s LIMIT 1000"],
		["o, i, avg(n)", "o, i", "i DESC, o NULLS FIRST"],
		["o, count()", "o", "o LIMIT 3, 7"],
		["o AS other, i + 1 AS next, count() AS c", "o, i", "c, other, i"],
		["s, count() AS c", "s HAVING c > 3 AND length(s) < 4", "c, s"],
		["to_low_cardinality(s) AS l, i, count()", "l, i", "l, i LIMIT 100"],
		["to_date(i) AS d, count()", "d", "d"],
	]) {
		const sql = `SELECT ${select} ${from} GROUP BY ${group} ORDER BY ${order}`;
		const { rows, isAnyOrder } = await ask(sql);
		// With a limit for the sort, groups keep their order.
		const { rows: expected, isAnyOrder: isOther } = await ask(sql, { ...cut, max_rows_to_sort: "1000000" });
		assert.equal(rows, expected, order);
		assert.ok(rows.includes("\t"));
		assert.deepEqual([isAnyOrder, isOther], [true, false], order);
	}
});

test("groups keep their order if it can be seen", async () => {
	for (const sql of [
		`SELECT s, count() AS c ${from} GROUP BY s ORDER BY c LIMIT 10`,
		`SELECT s, i, count() ${from} GROUP BY s, i ORDER BY s LIMIT 10`,
		`SELECT s, count() ${from} GROUP BY s ORDER BY s COLLATE 'en' LIMIT 10`,
		`SELECT s, count() ${from} GROUP BY s`,
		// 0 and -0 are two groups, but equal in a sort.
		"SELECT if(number % 2 = 0, 0., -0.) AS f, count() FROM numbers(10) GROUP BY f ORDER BY f",
		// The error would name another row.
		`SELECT s ${from} GROUP BY s ORDER BY to_int32(s), s LIMIT 10`,
		`SELECT s ${from} GROUP BY s ORDER BY row_number_in_block(), s LIMIT 10`,
		`SELECT s, array_join([1, 2]) AS a ${from} GROUP BY s ORDER BY a, s LIMIT 10`,
		`SELECT s, count() ${from} GROUP BY s WITH TOTALS ORDER BY s LIMIT 10`,
		`SELECT count() ${from} ORDER BY 1`,
	]) {
		const { rows, isAnyOrder } = await ask(sql);
		assert.doesNotMatch(rows, /Exception/);
		assert.equal(isAnyOrder, false, sql);
	}
});
