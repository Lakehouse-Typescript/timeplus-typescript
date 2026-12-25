import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import { formatOf } from "../../src/server/run-rows.ts";
import { TestClient } from "../system/support.ts";

const client = new TestClient();
const { engine } = client;

for (const name of ["t", "u"]) {
	assert.equal(await client.run(`CREATE STREAM ${name} (n int32, s string) ENGINE = MergeTree ORDER BY n`), "");
	for (const from of [0, 40]) {
		assert.equal(await client.run(`INSERT INTO ${name} SELECT number::int32, to_string(number) FROM numbers(${from}, 40)`), "");
	}
}

const inUse = (): string[] =>
	["t", "u"].filter((name) => {
		const table = engine.catalog.get({ database: "default", name });
		return table.isRead || !table.users.isFree();
	});

const queries = [
	"SELECT n FROM t",
	"SELECT n FROM t LIMIT 1",
	"SELECT n FROM t LIMIT 0",
	"SELECT n FROM t WHERE false",
	"SELECT DISTINCT n FROM t ORDER BY n LIMIT 1",
	"SELECT n FROM t UNION ALL SELECT n FROM u LIMIT 1",
	"SELECT n FROM t WHERE n IN (SELECT n FROM u LIMIT 1) LIMIT 1",
	"SELECT n FROM t WHERE (SELECT n FROM u ORDER BY n LIMIT 1) = 0 LIMIT 1",
	"SELECT t.n FROM t INNER JOIN u ON t.n = u.n LIMIT 1",
	"SELECT t.n FROM t LEFT JOIN u ON t.n = u.n WHERE false",
	"SELECT t.n FROM t INNER JOIN u ON t.n = u.n LIMIT 1 SETTINGS join_algorithm = 'full_sorting_merge'",
	"SELECT t.n FROM t INNER JOIN u ON t.n = u.n AND t.s = u.s LIMIT 1 SETTINGS join_algorithm = 'grace_hash'",
	"SELECT n FROM t SETTINGS max_result_rows = 1, result_overflow_mode = 'break', max_block_size = 1",
	"EXPLAIN PIPELINE SELECT n FROM t",
	"INSERT INTO u SELECT n, s FROM t LIMIT 1",
	// These fail: when the operators are built, before the first row, in the middle and at the end.
	"SELECT 1 FROM t ASOF JOIN u ON t.n = u.n AND t.n <= u.n SETTINGS join_algorithm = 'full_sorting_merge'",
	"SELECT s::int32, throw_if(n = 50) FROM t SETTINGS max_block_size = 10",
	"SELECT (SELECT n FROM t LIMIT 5)",
	"INSERT INTO u SELECT [n], s FROM t",
	"INSERT INTO u SELECT throw_if(n = 50), s FROM t",
	"SELECT n FROM t WHERE s = 'a'::int32",
];

test("nothing of a table is in use when a query is over, or when it has failed", async () => {
	for (const sql of queries) {
		await client.run(sql);
		assert.deepEqual(inUse(), [], sql);
		assert.equal(engine.queries.size, 0, sql);
	}
});

test("a query whose rows have a format that is not there is over", async () => {
	const context = new QueryContext(new Session(engine, "proton"));
	const result = await executeQuery("SELECT n FROM t FORMAT Nonsense", context);
	assert.throws(() => formatOf(result, context, "TabSeparated"), { codeName: "UNKNOWN_FORMAT" });
	assert.deepEqual(inUse(), []);
	assert.equal(engine.queries.size, 0);
});
