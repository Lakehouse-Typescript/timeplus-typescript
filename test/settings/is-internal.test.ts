import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "../system/support.ts";

test("queries that say they are internal do not count as SELECT queries", async () => {
	const client = new TestClient();
	const count = (): Promise<string> =>
		client.run("SELECT sum(value) FROM system.events WHERE event IN ('SelectQuery', 'HistoricalSelectQuery') SETTINGS is_internal = 1");
	const queries: readonly (readonly [query: string, counts: number])[] = [
		["SELECT 1 UNION ALL SELECT (SELECT 2)", 2],
		["SELECT 1 SETTINGS is_internal = 1", 0],
		["SELECT nix", 0],
		["EXPLAIN SELECT 1", 0],
		["SHOW STREAMS", 0],
	];
	for (const [query, counts] of queries) {
		const before = Number(await count());
		await client.run(query);
		assert.equal(Number(await count()) - before, counts, query);
	}
});
