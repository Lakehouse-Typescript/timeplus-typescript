import assert from "node:assert/strict";
import { test } from "node:test";
import { StreamClient } from "../stream/client.ts";
import { LiveQuery } from "./live.ts";

test("rows of cross joins come in blocks of the size that is wanted", async () => {
	const client = await StreamClient.start();
	for (const name of ["a", "b"]) assert.equal(await client.run(`create stream ${name} (i int) settings flush_threshold_count=1`), "");
	assert.equal(await client.run("insert into b (i) values (1), (2), (3)"), "");
	const query = "select a.i, b.i, block_size() from a cross join b settings max_joined_block_size_rows=";
	const live = [];
	for (const size of [2, 4, 5, 0]) live.push(await LiveQuery.start(client, `${query}${size}`));
	await LiveQuery.settle(live, 150);
	assert.equal(await client.run("insert into a (i) values (1), (2), (3)"), "");
	await LiveQuery.settle(live, 150);
	// The answers of Proton: a block that begins within the rows of `b` ends where the last row of `a` would if all of them began there.
	assert.deepEqual(
		live.map(({ text }) => text),
		[
			"1 1 2, 1 2 2, 1 3 2, 2 1 2, 2 2 2, 2 3 2, 3 1 2, 3 2 2, 3 3 1",
			"1 1 4, 1 2 4, 1 3 4, 2 1 4, 2 2 4, 2 3 4, 3 1 4, 3 2 4, 3 3 1",
			"1 1 5, 1 2 5, 1 3 5, 2 1 5, 2 2 5, 2 3 2, 3 1 2, 3 2 2, 3 3 2",
			"1 1 9, 1 2 9, 1 3 9, 2 1 9, 2 2 9, 2 3 9, 3 1 9, 3 2 9, 3 3 9",
		],
	);
	for (const running of live) await running.stop();
	await client.engine.stop();
});

test("queries of a union that end come before those that go on", async () => {
	const client = await StreamClient.start();
	assert.equal(await client.run("create stream s (i int) settings flush_threshold_count=1"), "");
	// Many rows are in the parts when the statement is done.
	for (const i of [1, 2]) assert.equal(await client.run(`insert into s (i) values (${i})`), "");
	const [first, second, last] = ["select 'a', i from table(s)", "select 'b', i from table(s)", "select 'c', i from s"];
	// The newer of two small parts is read first.
	const live = [
		await LiveQuery.start(client, `${last} union all ${first} union all ${second}`),
		await LiveQuery.start(client, `${first} union all ${last} settings seek_to='earliest'`),
	];
	await LiveQuery.settle(live, 150);
	assert.equal(await client.run("insert into s (i) values (3)"), "");
	await LiveQuery.settle(live, 150);
	assert.deepEqual(
		live.map(({ text }) => text),
		["a 2, a 1, b 2, b 1, c 3", "a 2, a 1, c 2, c 1, c 3"],
	);
	for (const running of live) await running.stop();
	await client.engine.stop();
});
