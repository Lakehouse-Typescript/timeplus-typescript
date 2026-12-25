import assert from "node:assert/strict";
import { test } from "node:test";
import { Timeplus } from "../../src/node.ts";

test("cells that nobody gives are the first value of an enum, and 1970 for dates", async () => {
	const db = await Timeplus.open();
	const columns = "(id int8, kind enum8('new' = 3, 'old' = 7), day date32, pair tuple(enum8('one' = 1), date32))";
	const empty = { kind: "new", day: "1970-01-01", pair: ["one", "1970-01-01"] };
	for (const engine of ["", "ENGINE = MergeTree ORDER BY id"]) {
		await db.exec(`CREATE STREAM t ${columns} ${engine}`);
		await db.insertFormat("t", "JSONEachRow", '{"id":1}\n{"id":2,"kind":null,"day":null}');
		await db.insertFormat("t", "CSVWithNames", "id\n3\n");
		await db.exec("INSERT INTO t (id, kind, day, pair) VALUES (4, DEFAULT, DEFAULT, DEFAULT)");
		if (engine === "") await db.exec("INSERT INTO t (id) VALUES (5)");
		const { rows } = await db.query(`SELECT kind, day, pair FROM ${engine === "" ? "table(t)" : "t"}`);
		assert.deepEqual(rows, new Array(rows.length).fill(empty));
		assert.equal(rows.length, engine === "" ? 5 : 4);
		await db.exec("DROP STREAM t");
	}
	const joined = await db.query(
		"SELECT r.day FROM (SELECT 1 AS k) AS l LEFT JOIN (SELECT 2 AS k, to_date32('2020-01-01') AS day) AS r ON l.k = r.k",
	);
	assert.deepEqual(joined.rows, [{ day: "1970-01-01" }]);
	await db.close();
});
