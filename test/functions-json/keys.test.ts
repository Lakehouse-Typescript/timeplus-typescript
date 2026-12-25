import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Timeplus } from "../../src/index.ts";

const db = await Timeplus.open();
after(() => db.close());

/** The rows in the order in which Proton gives them. */
const known: readonly (readonly [sql: string, rows: string])[] = [
	[
		`SELECT concat('{"a":', to_string(number % 7), '}')::json AS j, count() FROM numbers(100) GROUP BY j`,
		'{"a":3}\t14|{"a":4}\t14|{"a":5}\t14|{"a":2}\t14|{"a":0}\t15|{"a":1}\t15|{"a":6}\t14',
	],
	[
		`SELECT concat('{"a":', to_string(number % 7), '}')::json(a uint32) AS j, count() FROM numbers(100) GROUP BY j`,
		'{"a":5}\t14|{"a":0}\t15|{"a":2}\t14|{"a":3}\t14|{"a":1}\t15|{"a":6}\t14|{"a":4}\t14',
	],
	[
		`SELECT concat('{"a":', if(number % 2 = 0, '1', '"1"'), '}')::json AS j, count() FROM numbers(100) GROUP BY j`,
		'{"a":"1"}\t50|{"a":1}\t50',
	],
	[`SELECT number FROM numbers(6) LIMIT 1 BY concat('{"a":', to_string(number % 2), '}')::json(max_dynamic_paths=0)`, "0|1"],
	[`SELECT count(distinct concat('{"a":', to_string(number % 7), '}')::json) FROM numbers(100)`, "7"],
	["SELECT count(), (number % 3)::dynamic AS d FROM numbers(10) GROUP BY d", "4\t0|3\t1|3\t2"],
	[
		`SELECT count() FROM (SELECT concat('{"a":', to_string(number), '}')::json(a uint32) AS j FROM numbers(5))
		WHERE j IN (SELECT concat('{"a":', to_string(number), '}')::json(a uint32) FROM numbers(3))`,
		"3",
	],
	[
		"SELECT to_type_name(1::dynamic IN (SELECT 1::dynamic)), 1::dynamic IN (SELECT 1::dynamic), 1::dynamic NOT IN (1, 2)",
		"nullable(uint8)\t1\t1",
	],
	["SELECT count() FROM (SELECT number::dynamic AS j FROM numbers(5)) WHERE j IN (SELECT number FROM numbers(3))", "3"],
];

test("values of json and dynamic columns are keys", async () => {
	for (const [sql, rows] of known) {
		const result = await db.queryFormat(sql, "TabSeparated", undefined, { settings: { query_mode: "table" } });
		const text = new TextDecoder().decode(await result.bytes());
		assert.equal(text.trim().replaceAll("\n", "|"), rows, sql);
	}
});
