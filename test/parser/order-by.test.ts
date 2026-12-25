import assert from "node:assert/strict";
import { test } from "node:test";
import { formatNode, parseSelect } from "../../src/parser/index.ts";

test("order of nulls stays the same when a query is printed", () => {
	for (const [order, nullsLast] of [
		["x ASC", undefined],
		["x DESC", undefined],
		["x ASC NULLS LAST", true],
		["x ASC NULLS FIRST", false],
		["x DESC NULLS LAST", false],
		["x DESC NULLS FIRST", true],
	] as const) {
		const sql = `SELECT x FROM t ORDER BY ${order}`;
		const node = parseSelect(sql);
		const [query] = node.queries;
		assert.equal(query?.kind === "select" ? query.orderBy?.[0]?.nullsLast : "no query", nullsLast, order);
		assert.equal(formatNode(node), sql);
	}
});
