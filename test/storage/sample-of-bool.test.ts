import assert from "node:assert/strict";
import { test } from "node:test";
import { StreamClient } from "../stream/client.ts";

test("a bool can be the key for SAMPLE, and counts as the byte that it is", async () => {
	const client = await StreamClient.start();
	const table = "create stream e (a int32, b bool) engine = MergeTree order by (b, a) sample by b settings index_granularity = 2";
	assert.equal(await client.run(table, "insert into e select number, number % 2 from numbers(10)"), "");
	const sum = (sample: string): Promise<string> => client.run(`select count(), sum(a) from e sample ${sample}`);
	assert.equal(await sum("1/2"), "10\t45");
	assert.equal(await sum("1/2 offset 1/2"), "0\t0");
	assert.equal(await sum("1/256"), "5\t20");
	assert.equal(await sum("1/256 offset 1/256"), "5\t25");
	assert.match(await client.run("create stream g (a int8) engine = MergeTree order by a sample by a"), /Must be one unsigned integer type/);
	await client.engine.stop();
});
