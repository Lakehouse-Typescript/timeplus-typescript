import assert from "node:assert/strict";
import { test } from "node:test";
import type { Column, Value } from "../../src/columns/index.ts";
import { Chunk } from "../../src/processors/chunk.ts";
import type { JoinDescription } from "../../src/processors/descriptions.ts";
import { joinedHeader } from "../../src/processors/join/join.ts";
import { canAskForKeys, KeyValueSide, type KeyValueSource } from "../../src/processors/join/key-value-join.ts";
import { FilledJoinTransform } from "../../src/processors/operators/joining.ts";
import { ChunksSource } from "../../src/processors/operators/sources.ts";
import { type DataType, makeNullableSafe, types } from "../../src/types/index.ts";

function columnOf(type: DataType, values: readonly Value[]): Column {
	const builder = type.builder(values.length);
	for (const value of values) builder.append(value);
	return builder.finish();
}

const left = [
	{ name: "id", type: types.uint32 },
	{ name: "v", type: types.uint32 },
];

/** A dictionary with the keys 1, 2 and 4. */
const source: KeyValueSource = {
	header: [
		{ name: "id", type: types.uint32 },
		{ name: "s", type: types.string },
	],
	keys: ["id"],
	find([key], _types, names) {
		const texts = new Map([
			[1, "a"],
			[2, "b"],
			[4, "d"],
		]);
		const keys = key!.toArray() as number[];
		const values = keys.map((one) => texts.get(one) ?? "?");
		return { columns: names.map(() => columnOf(types.string, values)), found: Uint8Array.from(keys, (one) => (texts.has(one) ? 1 : 0)) };
	},
};

async function join(kind: JoinDescription["kind"], strictness: JoinDescription["strictness"], useNulls = false): Promise<Value[][]> {
	const orNull = (type: DataType): DataType => (useNulls ? makeNullableSafe(type) : type);
	const description: JoinDescription = {
		kind,
		strictness,
		clauses: [{ leftKeys: ["id"], rightKeys: ["id"] }],
		asofInequality: "greater_or_equals",
		useNulls,
		addedColumns: [
			{ name: "b.id", type: orNull(types.uint32), source: "id" },
			{ name: "s", type: orNull(types.string) },
		],
		rightKeysFromLeft: [],
		limits: { maxRows: 0, maxBytes: 0, overflow: "throw" },
		maxBlockSize: 0,
		unmatchedBlockSize: 65409,
	};
	assert.ok(canAskForKeys(description, source.keys));
	const ids = [0, 1, 2, 3, 4, 5];
	const columns = [
		columnOf(types.uint32, ids),
		columnOf(
			types.uint32,
			ids.map((id) => id * 100),
		),
	];
	const input = new ChunksSource("Rows", left, [new Chunk(columns, ids.length)]);
	const operator = new FilledJoinTransform(input, joinedHeader(left, description), new KeyValueSide(source), description);
	const rows: Value[][] = [];
	for (let chunk = await operator.next(); chunk; chunk = await operator.next()) {
		for (let row = 0; row < chunk.rows; row++) rows.push(chunk.columns.map((column) => column.get(row)));
	}
	return rows;
}

// The expected rows are those of joins with a dictionary in Proton 3.0.33.
test("joins that ask for each key", async () => {
	const matched = [
		[1, 100, 1, "a"],
		[2, 200, 2, "b"],
		[4, 400, 4, "d"],
	];
	assert.deepEqual(await join("inner", "all"), matched);
	assert.deepEqual(await join("left", "semi"), matched);
	const all = (missing: Value[]): Value[][] => [
		[0, 0, ...missing],
		[1, 100, 1, "a"],
		[2, 200, 2, "b"],
		[3, 300, ...missing],
		[4, 400, 4, "d"],
		[5, 500, ...missing],
	];
	assert.deepEqual(await join("left", "all"), all([0, ""]));
	assert.deepEqual(await join("left", "any", true), all([null, null]));
	assert.deepEqual(await join("left", "anti"), [
		[0, 0, 0, ""],
		[3, 300, 3, ""],
		[5, 500, 5, ""],
	]);
	assert.deepEqual((await join("left", "anti", true)).at(-1), [5, 500, 5, null]);
});
