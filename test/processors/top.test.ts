import assert from "node:assert/strict";
import { test } from "node:test";
import { type Column, ColumnNullable, ColumnString, ColumnVector } from "../../src/columns/index.ts";
import { rowsCompare, type SortKey } from "../../src/processors/sort/compare.ts";
import { strictOrder } from "../../src/processors/sort/stable.ts";
import { firstRows } from "../../src/processors/sort/top.ts";

let seed = 7;
function random(below: number): number {
	seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
	return Math.floor((seed / 2 ** 32) * below);
}

/** Columns with values that are often next to each other, some also with few different ones. */
const makers: readonly ((rows: number, range: number) => Column)[] = [
	(rows, range) =>
		new ColumnVector(
			"u8",
			Uint8Array.from({ length: rows }, () => random(Math.min(range, 256))),
		),
	(rows, range) =>
		new ColumnVector(
			"i32",
			Int32Array.from({ length: rows }, () => random(range) - (range >> 1)),
		),
	(rows, range) =>
		new ColumnVector(
			"u32",
			Uint32Array.from({ length: rows }, () => 0xffffffff - random(range)),
		),
	(rows, range) =>
		new ColumnVector(
			"f64",
			Float64Array.from({ length: rows }, () => (random(20) === 0 ? Number.NaN : random(range) / 8 - 3)),
		),
	(rows, range) =>
		new ColumnVector(
			"i64",
			BigInt64Array.from({ length: rows }, () => BigInt(random(range) - 50) * 0x7fffffffn),
		),
	(rows, range) =>
		new ColumnVector(
			"u64",
			BigUint64Array.from({ length: rows }, () => BigInt.asUintN(64, BigInt(random(range) - 50))),
		),
	(rows, range) => ColumnString.of(Array.from({ length: rows }, () => `the same${random(range)}${"xy\xff".slice(random(4))}`)),
	(rows, range) =>
		ColumnString.of(
			Array.from({ length: rows }, () => String.fromCharCode(...Array.from({ length: random(9) }, () => random(range) % 256))),
		),
	(rows, range) =>
		new ColumnNullable(
			new ColumnVector(
				"u32",
				Uint32Array.from({ length: rows }, () => random(range)),
			),
			Uint8Array.from({ length: rows }, () => (random(30) === 0 ? 1 : 0)),
		),
];

test("the first rows are those of a full sort, unless some of them are equal", () => {
	let found = 0;
	for (let round = 0; round < 1200; round++) {
		const rows = 100 + random(900);
		const limit = 1 + random(rows >> 3);
		const range = [5, 300, 100_000_000][random(3)]!;
		const keys = Array.from(
			{ length: 1 + random(3) },
			(_, i): SortKey => ({
				column: makers[i === 0 ? round % makers.length : random(makers.length)]!(rows, range),
				direction: random(2) === 0 ? 1 : -1,
				nullsDirection: random(2) === 0 ? 1 : -1,
			}),
		);
		const compare = rowsCompare(keys);
		const all = Array.from({ length: rows }, (_, row) => row).sort(compare);
		const isClear = all.slice(0, limit).every((row, i) => compare(row, all[i + 1]!) !== 0);
		const first = firstRows(keys, rows, limit);
		assert.deepEqual(first && [...first], isClear ? all.slice(0, limit) : undefined, `round ${round}`);
		if (first) found++;
	}
	assert.ok(found > 300 && found < 1100, `${found}`);
});

test("rows that are all different have one order, others none", () => {
	let found = 0;
	for (let round = 0; round < 600; round++) {
		const rows = [2, 30, 300, 2000][random(4)]!;
		const range = [300, 100_000, 100_000_000][random(3)]!;
		const keys = Array.from(
			{ length: 1 + random(3) },
			(_, i): SortKey => ({
				column: makers[i === 0 ? round % makers.length : random(makers.length)]!(rows, range),
				direction: random(2) === 0 ? 1 : -1,
				nullsDirection: random(2) === 0 ? 1 : -1,
			}),
		);
		const compare = rowsCompare(keys);
		const all = Array.from({ length: rows }, (_, row) => row).sort(compare);
		if (round % 5 === 0) for (const [i, key] of keys.entries()) keys[i] = { ...key, column: key.column.gather(Uint32Array.from(all)) };
		const isClear = all.every((row, i) => i === 0 || compare(all[i - 1]!, row) !== 0);
		const expected = round % 5 === 0 ? all.map((_, i) => i) : all;
		const order = strictOrder(keys, rows);
		assert.deepEqual(order && [...order], isClear ? expected : undefined, `round ${round}`);
		if (order) found++;
	}
	assert.ok(found > 100 && found < 550, `${found}`);
});
