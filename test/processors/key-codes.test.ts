import assert from "node:assert/strict";
import { test } from "node:test";
import { type Column, ColumnLowCardinality, ColumnNullable, ColumnString, ColumnVector } from "../../src/columns/index.ts";
import { distinctTable } from "../../src/processors/hash-table/choose.ts";
import { keyCodes } from "../../src/processors/hash-table/codes.ts";

let seed = 5;
function random(below: number): number {
	seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
	return Math.floor((seed / 2 ** 32) * below);
}

const makers: readonly ((rows: number, range: number) => Column)[] = [
	(rows, range) =>
		new ColumnVector(
			"u8",
			Uint8Array.from({ length: rows }, () => random(range)),
		),
	(rows, range) =>
		new ColumnVector(
			"i16",
			Int16Array.from({ length: rows }, () => random(range) - 7),
		),
	(rows, range) =>
		new ColumnVector(
			"u32",
			Uint32Array.from({ length: rows }, () => 0x7fffffff + random(range)),
		),
	(rows, range) =>
		new ColumnVector(
			"i64",
			BigInt64Array.from({ length: rows }, () => BigInt(random(range)) - 3n),
		),
	(rows, range) =>
		new ColumnVector(
			"u64",
			BigUint64Array.from({ length: rows }, () => 0xffffffff00000000n + BigInt(random(range))),
		),
	(rows, range) =>
		new ColumnLowCardinality(
			ColumnString.of(Array.from({ length: range }, (_, i) => `value ${i % (range - 1)}`)),
			Uint32Array.from({ length: rows }, () => random(range)),
		),
	(rows, range) =>
		new ColumnNullable(
			new ColumnVector(
				"u16",
				Uint16Array.from({ length: rows }, () => random(range)),
			),
			Uint8Array.from({ length: rows }, () => (random(8) === 0 ? 1 : 0)),
		),
	(rows, range) =>
		new ColumnVector(
			"f64",
			Float64Array.from({ length: rows }, () => random(range) / 2),
		),
];

test("keys out of a small range get the same groups as all others", () => {
	let used = 0;
	for (let round = 0; round < 400; round++) {
		const chosen = Array.from({ length: 1 + (round % 3) }, () => makers[random(makers.length)]!);
		const range = [2, 6, 40, 200][random(4)]!;
		const blocks = [3000, 1024, 5000].map((rows) => chosen.map((make) => make(rows, range)));
		const quick = distinctTable(blocks[0]!);
		const slow = distinctTable(blocks[0]!);
		for (const columns of blocks) {
			const rows = columns[0]!.size;
			if (keyCodes(columns, rows)) used++;
			const groups = new Uint32Array(rows);
			quick.insert(columns, rows, groups);
			// too few rows at once for the shorter way
			const expected = new Uint32Array(rows);
			const fresh: number[] = [];
			for (let start = 0; start < rows; start += 1000) {
				const end = Math.min(rows, start + 1000);
				const some = columns.map((column) => column.slice(start, end));
				const added = slow.insert(some, end - start, expected.subarray(start, end));
				for (let i = 0; i < added; i++) fresh.push(start + slow.fresh[i]!);
			}
			assert.deepEqual(groups, expected, `round ${round}`);
			assert.deepEqual([...quick.fresh.subarray(0, quick.added)], fresh);
			assert.equal(quick.size, slow.size);
			assert.deepEqual(quick.order(), slow.order());
		}
	}
	assert.ok(used > 300 && used < 1100, `${used}`);
});
