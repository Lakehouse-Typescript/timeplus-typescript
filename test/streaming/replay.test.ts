import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChunkContext } from "../../src/processors/chunk.ts";
import { type ReplayOptions, ReplayTransform } from "../../src/streaming/replay.ts";
import { StreamClient } from "../stream/client.ts";
import { ChunkSource, chunkOf, headerOf, SavedStates } from "./chunks.ts";

const header = headerOf({ t: "datetime64(3, 'UTC')", a: "int32", _tp_sn: "int64" });
/** Rows with a time in milliseconds and a number. */
const rows = (sn: number, list: readonly (readonly [number, number])[], context?: ChunkContext) =>
	chunkOf(
		header,
		list.map(([time, a]) => [BigInt(time), a, BigInt(sn)]),
		context,
	);

/** The numbers of the rows of each chunk, and when they came. */
async function replay(source: ChunkSource, options: Partial<ReplayOptions>): Promise<string[]> {
	let now = 0;
	const alarm = (milliseconds: number, done: () => void) => {
		queueMicrotask(() => {
			now += milliseconds;
			done();
		});
		return () => {};
	};
	const operator = new ReplayTransform(source, { speed: 1, timeColumn: "t", lastSequences: [100], ...options }, () => now, alarm);
	const texts: string[] = [];
	for (let chunk = await operator.next(); chunk; chunk = await operator.next()) {
		texts.push(`${Math.round(now)}: ${chunk.context?.checkpoint ? "checkpoint" : chunk.columns[1]!.toArray().join(" ")}`);
	}
	return texts;
}

test("rows come with the pauses that were between them", async () => {
	const chunks = () => [
		rows(1, [
			[1000, 1],
			[1000, 2],
			[1500, 3],
		]),
		rows(2, [[3500, 4]]),
		rows(3, [
			// Rows that go back in time are left out.
			[3000, 5],
			[3600, 6],
		]),
	];
	assert.deepEqual(await replay(new ChunkSource(header, chunks()), {}), ["0: 1 2", "500: 3", "2500: 4", "2600: 6"]);
	assert.deepEqual(await replay(new ChunkSource(header, chunks()), { speed: 0.5 }), ["0: 1 2", "1000: 3", "5000: 4", "5200: 6"]);
	const start = "1970-01-01 00:00:00.400";
	assert.deepEqual(await replay(new ChunkSource(header, chunks()), { start }), ["600: 1 2", "1100: 3", "3100: 4", "3200: 6"]);
	assert.deepEqual(await replay(new ChunkSource(header, chunks()), { end: "1970-01-01 00:00:03.5" }), ["0: 1 2", "500: 3"]);
	assert.deepEqual(await replay(new ChunkSource(header, chunks()), { start: "1970-01-01 00:00:04", end: start }), []);
	// After the last old rows there are no more pauses.
	assert.deepEqual(await replay(new ChunkSource(header, chunks()), { lastSequences: [2] }), ["0: 1 2", "500: 3", "2500: 4", "2500: 5 6"]);
});

test("shards wait on their own, and a checkpoint comes after the rows that wait", async () => {
	const chunks = [
		rows(1, [[1000, 1]], { input: 0 }),
		rows(1, [[9000, 10]], { input: 1 }),
		rows(2, [[2000, 2]], { input: 0 }),
		rows(2, [[9100, 11]], { input: 1 }),
		rows(3, [[2050, 3]], { input: 0 }),
		new SavedStates().chunk(header),
		rows(4, [[2060, 4]], { input: 0 }),
	];
	const lastSequences = [100, 100];
	const expected = ["0: 1", "0: 10", "100: 11", "1000: 2", "1050: 3", "1050: checkpoint", "1060: 4"];
	assert.deepEqual(await replay(new ChunkSource(header, chunks), { lastSequences }), expected);
});

test("old rows of a stream are replayed", async () => {
	const client = await StreamClient.start();
	await client.run("create stream s (a int32, t datetime64(3)) settings logstore_flush_messages = 1");
	for (const [a, t] of [
		[1, "00:00:00"],
		[2, "00:00:10"],
		[3, "00:00:11"],
	]) {
		await client.run(`insert into s (a, t) values (${a}, '2020-01-01 ${t}')`);
	}
	const settings = "seek_to = 'earliest', replay_speed = 100, replay_time_column = 't'";
	const started = performance.now();
	const text = await client.run(`select a from s limit 3 settings ${settings}`);
	const took = performance.now() - started;
	assert.equal(text, "1\n2\n3");
	assert.ok(took >= 100 && took < 1000, `${took} ms`);
	assert.match(
		await client.run(`select a from s settings replay_speed = 1, replay_time_column = 'a'`),
		/must be DateTime64 or DateTim32 type/,
	);
	await client.engine.stop();
});
