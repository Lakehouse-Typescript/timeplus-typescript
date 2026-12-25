import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { TestClient } from "./support.ts";

const rowsOf = ['0\t{"a":1,"b":[1,2]}', "1\t\\N", '2\t{"c":"x"}', "3\t\\N"].join("\n");

for (const [form, size] of [
	["wide", 1],
	["compact", 1_000_000_000],
] as const) {
	test(`tables keep json that can be null in ${form} parts, also when these are merged`, async () => {
		const client = new TestClient();
		await client.run(
			`create stream t (i int32, j nullable(json)) engine = MergeTree order by i settings min_bytes_for_wide_part = ${size}`,
		);
		assert.equal(await client.run(`insert into t select 0, '{"a" : 1, "b" : [1, 2]}' union all select 1, null`), "");
		assert.equal(await client.run(`insert into t select 2, '{"c" : "x"}' union all select 3, null`), "");
		assert.equal(await client.run("select i, j from t order by i"), rowsOf);
		assert.equal(await client.run("optimize stream t final", "select i, j from t order by i"), rowsOf);
		assert.equal(await client.run("select j.a, j.c, is_null(j) from t order by i limit 2"), "1\t\\N\tfalse\n\\N\t\\N\ttrue");
	});
}

test("streams keep json that can be null in parts", async () => {
	const client = new TestClient();
	await client.run("create stream s (i int32, j nullable(json))");
	assert.equal(await client.run(`insert into s (i, j) select 0, '{"a" : 1, "b" : [1, 2]}' union all select 1, null`), "");
	assert.equal(await client.run(`insert into s (i, j) select 2, '{"c" : "x"}' union all select 3, null`), "");
	let found = "";
	for (let i = 0; i < 50 && found !== rowsOf; i++) {
		await wait(200);
		found = await client.run("select i, j from table(s) order by i");
	}
	assert.equal(found, rowsOf);
	await client.engine.stop();
});
