import assert from "node:assert/strict";
import { test } from "node:test";
import { type ChunkContext, emptyChunk, TIMEOUT_WATERMARK } from "../../src/processors/chunk.ts";
import { LimitByTransform } from "../../src/processors/operators/limit-by.ts";
import { inOneStream } from "../../src/processors/operators/shrink-resize.ts";
import { ChunkSource, chunkOf, headerOf, read, SavedStates } from "./chunks.ts";

const header = headerOf({ k: "int32" });
const rows = (values: readonly number[], context?: ChunkContext) =>
	chunkOf(
		header,
		values.map((value) => [value]),
		context,
	);

test("the rows of several inputs become one stream", async () => {
	const states = new SavedStates();
	const source = new ChunkSource(
		header,
		[rows([1], { input: 0, historicalStart: true }), rows([2, 3], { input: 1, consecutive: true }), rows([4]), states.chunk(header)],
		2,
	);
	const one = inOneStream(source);
	assert.equal(one.streams, 1);
	assert.deepEqual(await read(one), ["1", "2, 3 {consecutive=true}", "4", "{checkpoint}"]);
	const single = new ChunkSource(header, []);
	assert.equal(inOneStream(single), single);
});

test("the watermark is the earliest one of all inputs", async () => {
	const at = (input: number, watermark: bigint) => emptyChunk(header, { input, watermark });
	const chunks = [
		at(0, 5n),
		at(1, 3n),
		at(1, 9n),
		at(0, 4n),
		at(0, TIMEOUT_WATERMARK),
		at(0, 10n),
		at(1, 12n),
		emptyChunk(header, { watermark: 20n }),
	];
	const expected = ["", "{watermark=3}", "{watermark=5}", "", "{watermark=9}", "", "{watermark=10}", "{watermark=20}"];
	assert.deepEqual(await read(inOneStream(new ChunkSource(header, chunks, 2))), expected);
});

test("LIMIT BY counts the rows of all shards together", async () => {
	const source = new ChunkSource(header, [rows([1, 2], { input: 0 }), rows([1, 3], { input: 1 }), rows([2, 3, 4], { input: 0 })], 2);
	assert.deepEqual(await read(new LimitByTransform(inOneStream(source), 1, 0, ["k"], true)), ["1, 2", "3", "4"]);
});
