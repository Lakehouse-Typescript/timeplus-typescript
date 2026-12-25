import assert from "node:assert/strict";
import { test } from "node:test";
import type { Header } from "../../src/common/block.ts";
import type { Chunk } from "../../src/processors/chunk.ts";
import type { JoinDescription } from "../../src/processors/descriptions.ts";
import type { Operator } from "../../src/processors/operator.ts";
import { type HashJoinOptions, StreamingHashJoin } from "../../src/streaming/join/hash-join.ts";
import { AligningJoinOperator, StreamingJoinOperator } from "../../src/streaming/join/operators.ts";
import { ChunkSource, chunkOf, headerOf, SavedStates, textOf } from "../streaming/chunks.ts";

const left = headerOf({ k: "int32", t: "string", at: "datetime64(3, 'UTC')" });
const right = headerOf({ "b.k": "int32", "b.t": "string", "b.at": "datetime64(3, 'UTC')" });
const output = headerOf({ k: "int32", t: "string", "b.t": "string" });

const describe = (change: Partial<JoinDescription> = {}): JoinDescription => ({
	kind: "inner",
	strictness: "all",
	clauses: [{ leftKeys: ["k"], rightKeys: ["b.k"], leftCondition: "", rightCondition: "" }],
	addedColumns: [{ name: "b.t", type: right[1]!.type }],
	rightKeysFromLeft: [],
	useNulls: false,
	anyTakesLast: false,
	asofInequality: "greater_or_equals",
	limits: { maxRows: 0, maxBytes: 0, overflow: "throw" },
	maxBlockSize: 0,
	unmatchedBlockSize: 65409,
	...change,
});

const append = { storage: "append", changelog: false };
const plain: HashJoinOptions = { hybrid: false, changelog: false, left: append, right: append, versions: 3, maxBytes: 1 << 20 };
const join = (change: Partial<JoinDescription> = {}, options: Partial<HashJoinOptions> = {}): StreamingHashJoin =>
	new StreamingHashJoin(left, right, output, describe(change), { ...plain, ...options });

/** Rows as `[key, text, second]`. */
const rowsOf = (header: Header, rows: readonly (readonly [number, string, number])[], context?: Chunk["context"]): Chunk =>
	chunkOf(
		header,
		rows.map(([key, text, second]) => [key, text, BigInt(second * 1000)]),
		context,
	);
const l = (rows: readonly (readonly [number, string, number])[], context?: Chunk["context"]): Chunk => rowsOf(left, rows, context);
const r = (rows: readonly (readonly [number, string, number])[], context?: Chunk["context"]): Chunk => rowsOf(right, rows, context);

async function readAll(operator: Operator): Promise<string[]> {
	const texts: string[] = [];
	for (let chunk = await operator.next(); chunk; chunk = await operator.next()) {
		const text = textOf(operator.header, chunk);
		if (text) texts.push(text);
	}
	return texts;
}

test("the watermark of a join is that of the side that is behind", async () => {
	const lefts = new ChunkSource(left, [
		l([[1, "a1", 1]], { watermark: 5n }),
		l([[1, "a2", 2]], { watermark: 9n }),
		l([], { watermark: 12n }),
	]);
	const rights = new ChunkSource(right, [r([[1, "b1", 1]], { watermark: 7n }), r([], { watermark: 8n }), r([], { watermark: 20n })]);
	const operator = new StreamingJoinOperator("StreamingJoinTransform", output, lefts, rights, join());
	assert.deepEqual(await readAll(operator), ["1 a1 b1 {watermark=5}", "1 a2 b1 {watermark=8}", "{watermark=12}"]);
});

test("no row comes in between those that belong together", async () => {
	const lefts = new ChunkSource(left, [l([[1, "a1", 1]], { consecutive: true }), l([[1, "a2", 1]]), l([]), l([])]);
	const rights = new ChunkSource(right, [r([]), r([[1, "b1", 1]]), r([[1, "b2", 1]])]);
	const operator = new StreamingJoinOperator("StreamingJoinTransform", output, lefts, rights, join());
	assert.deepEqual(await readAll(operator), ["1 a1 b1, 1 a2 b1", "1 a1 b2, 1 a2 b2"]);
});

test("states of another join are refused", async () => {
	const states = new SavedStates();
	const save = (from: StreamingHashJoin): Promise<void> => states.saveInSteps(1, 2, (output) => from.save(output));
	const load = (into: StreamingHashJoin): boolean => states.load(1, (reader, version) => into.load(reader, version));
	const first = join();
	first.take(false, r([[1, "b1", 1]]).columns, 1);
	await save(first);
	const second = join();
	assert.equal(load(second), true);
	const { joined } = second.take(true, l([[1, "a1", 1]]).columns, 1);
	assert.equal(joined[0]!.rows, 1);
	assert.throws(() => load(join({ kind: "left" })), /Failed to recover hash join checkpoint\. .* are not the same, checkpointed=/i);
	assert.throws(() => load(join({}, { hybrid: true })), /Failed to recover hash join checkpoint/);
	assert.throws(() => load(join({}, { right: { storage: "versioned_kv", changelog: false } })), /Failed to recover hash join checkpoint/);
});

test("a limit on the memory of the rows", () => {
	const small = join({}, { maxBytes: 100 });
	const { columns } = r(Array.from({ length: 100 }, (_, i) => [i, `text ${i}`, i] as const));
	assert.throws(() => small.take(false, columns, 100), /Streaming join's memory reaches max size: 100|join_max_buffered_bytes/);
});

test("rows wait for the time of the other side", async () => {
	const lefts = new ChunkSource(left, [l([[1, "a1", 10]]), l([[1, "a2", 20]]), l([[1, "a3", 30]])]);
	const rights = new ChunkSource(right, [r([[1, "b1", 5]]), r([[1, "b2", 11]]), r([[1, "b3", 25]]), r([[1, "b4", 40]])]);
	let now = 0;
	const clock = (): number => now++;
	const alignment = { lag: 2000, left: "at", right: "b.at", quietAfter: 1_000_000 };
	const latest = join({ kind: "left", strictness: "latest" });
	const operator = new AligningJoinOperator("StreamingJoinTransformWithAlignment", output, lefts, rights, latest, alignment, clock);
	const rows = await readAll(operator);
	assert.deepEqual(rows, ["1 a1 b2", "1 a2 b2", "1 a3 b3"]);
});
