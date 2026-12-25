import assert from "node:assert/strict";
import { test } from "node:test";
import { formatNode, parseQueryPipe } from "../../src/parser/index.ts";

const pipes = [
	["select 1 as a | where a > 0", "SELECT * FROM (SELECT 1 AS a) WHERE a > 0"],
	[
		"with 1 as x select x | select sum(x) as y group by x | where y;",
		"SELECT * FROM (SELECT sum(x) AS y FROM (WITH 1 AS x SELECT x) GROUP BY x) WHERE y",
	],
	[
		"select 1 as a | where a > 0 | where a < 5 | select a + 1",
		"SELECT a + 1 FROM (SELECT * FROM (SELECT * FROM (SELECT 1 AS a) WHERE a > 0) WHERE a < 5)",
	],
	["select 1 as a | insert into db.t (b)", "INSERT INTO db.t (b) SELECT 1 AS a"],
	["select 1 as a | create stream s", "CREATE STREAM s ENGINE = MergeTree ORDER BY tuple() AS SELECT 1 AS a"],
	["drop stream s", "DROP STREAM s"],
] as const;

test("queries with pipes", () => {
	for (const [query, printed] of pipes) assert.equal(formatNode(parseQueryPipe(query)), printed);
	for (const [query, message] of [
		["select 1 | select 2 from t", /^Syntax error \(querypipe\): failed at position 11 \('from'\)/],
		["select 1 | drop stream t", /Expected one of: SELECT query, SELECT, WHERE$/],
		["select 1 as a | where a > 0 | limit 1", /failed at position 2 \('limit'\): limit 1\. Expected one of: SELECT query, SELECT, WHERE$/],
		["select 1 x 2", /^Syntax error \(querypipe\): failed at position 12 \('2'\)/],
	] as const) {
		assert.throws(() => parseQueryPipe(query), { codeName: "SYNTAX_ERROR", message });
	}
});
