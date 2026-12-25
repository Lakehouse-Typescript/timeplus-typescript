import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalEngine } from "../../src/engine.ts";
import { ActionsDag } from "../../src/interpreter/actions.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { DedupTransform } from "../../src/streaming/dedup.ts";
import { run } from "../processors/support.ts";
import { StreamClient } from "../stream/client.ts";
import { ChunkSource, chunkOf, headerOf, read, SavedStates, textOf } from "./chunks.ts";

const header = headerOf({ a: "int32", s: "string" });

function dedup(source: ChunkSource, keys: readonly string[], timeout: number, limit: number, clock: () => number = () => 0) {
	const actions = new ActionsDag(new QueryContext(new Session(new LocalEngine(), "default")), header);
	return new DedupTransform(source, header, { actions, keys, timeout, limit, hybrid: false }, clock);
}

const rows = (...numbers: readonly number[]) =>
	chunkOf(
		header,
		numbers.map((a) => [a, `s${a}`]),
	);

test("the oldest keys are forgotten when there are more than the limit", async () => {
	const source = new ChunkSource(header, [rows(1, 2, 3, 1), rows(1, 2, 3), rows(4, 5), rows(1, 2, 3, 4, 5)]);
	// Keys are forgotten before a chunk, not within it.
	assert.deepEqual(await read(dedup(source, ["a"], 0, 2)), ["1 s1, 2 s2, 3 s3", "1 s1", "4 s4, 5 s5", "1 s1, 2 s2, 3 s3"]);
});

test("keys are forgotten after a time", async () => {
	let now = 0;
	const source = new ChunkSource(header, []);
	const operator = dedup(source, ["s"], 2, 0, () => now);
	const next = async (time: number, ...numbers: number[]) => {
		now = time;
		source.add(rows(...numbers));
		return textOf(header, (await operator.next())!);
	};
	assert.equal(await next(0, 1), "1 s1");
	assert.equal(await next(1000, 1, 2), "2 s2");
	assert.equal(await next(2000, 1, 2), "");
	assert.equal(await next(2001, 1, 2), "1 s1");
	assert.equal(await next(3001, 1, 2), "2 s2");
});

test("a checkpoint keeps the keys and how old they are", async () => {
	let now = 5000;
	const states = new SavedStates();
	const first = dedup(new ChunkSource(header, [rows(1, 2), states.chunk(header)]), ["a", "s"], 2, 0, () => now);
	assert.deepEqual(await read(first), ["1 s1, 2 s2", "{checkpoint}"]);
	now = 100;
	const source = new ChunkSource(header, [rows(1, 2, 3)]);
	const second = dedup(source, ["a", "s"], 2, 0, () => now);
	second.restore(states);
	assert.equal(textOf(header, (await second.next())!), "3 s3");
	now = 2100;
	source.add(rows(1, 2, 3));
	assert.equal(textOf(header, (await second.next())!), "");
	now = 2101;
	source.add(rows(1, 2, 3));
	assert.equal(textOf(header, (await second.next())!), "1 s1, 2 s2, 3 s3");
});

test("dedup over old rows as in Proton", async () => {
	const from = (keys: string) =>
		run(`with t as (select number % 5000 as x from numbers(30000)) select count(), sum(x) from dedup(t, ${keys})`, {
			max_block_size: "2000",
		});
	assert.equal(await from("x"), "5000\t12497500");
	assert.equal(await from("x, 10s, 1000"), "30000\t74985000");
	assert.equal(await from("x, 0s, 5000"), "5000\t12497500");
	assert.equal(await from("to_string(x), x % 2, 0"), "5000\t12497500");
	assert.match(
		await run("with t as (select null as x) select * from dedup(t, x)"),
		/^Code: 48\. .*nullable\(nothing\) in case if value is NULL/,
	);
});

test("dedup of a stream without an end", async () => {
	const client = await StreamClient.start();
	await client.run("create stream s (a int32)");
	const live = client.run("select a from dedup(s, a) limit 3");
	await new Promise((resolve) => setTimeout(resolve, 20));
	for (const a of [1, 1, 2, 1, 2, 3]) await client.run(`insert into s (a) values (${a})`);
	assert.equal(await live, "1\n2\n3");
	await client.engine.stop();
});

test("the keys that dedup keeps count for max_memory_usage", async () => {
	const query = (call: string) =>
		run(`with t as (select number as x, to_string(number) as s from numbers(2000000)) select count() from ${call}`, {
			max_memory_usage: "50000000",
		});
	assert.match(await query("dedup(t, s, 0s, 0)"), /^Code: 241\./);
	assert.equal(await query("dedup(t, s, 0s, 1000)"), "2000000");
});
