import assert from "node:assert/strict";
import { test } from "node:test";
import { ColumnVector, VectorBuilder, type VectorKind } from "../../src/columns/index.ts";
import { countSet, isSet, maskRows } from "../../src/columns/loops.ts";

const kinds: VectorKind[] = ["u8", "u16", "u32", "u64", "i8", "i16", "i32", "i64", "f32", "f64"];
const samples = [0, 1, 7, 100, 127, 3, 0, 55, 90, 12, 64];

function make(kind: VectorKind): ColumnVector {
	const sign = kind.startsWith("u") ? 1 : -1;
	const values = Array.from({ length: 300 }, (_, i) => samples[i % 11]! * (i % 3 === 0 ? sign : 1));
	return ColumnVector.of(kind, kind === "u64" || kind === "i64" ? values.map(BigInt) : values);
}

const valuesOf = (column: { size: number; get(row: number): unknown }) => Array.from({ length: column.size }, (_, row) => column.get(row));

test("numbers of all kinds are filtered and picked by their rows", () => {
	for (const kind of kinds) {
		const column = make(kind);
		const all = valuesOf(column);
		for (const every of [1, 2, 3, 40, 299, 1000]) {
			// Any byte other than 0 counts.
			const mask = Uint8Array.from(all, (_, row) => (row % every === every - 1 ? 1 + (row % 255) : 0));
			const rows = all.flatMap((_, row) => (mask[row] === 0 ? [] : [row]));
			const wanted = rows.map((row) => all[row]);
			assert.deepEqual([...maskRows(mask, rows.length)], rows);
			assert.deepEqual(valuesOf(column.filter(mask, rows.length)), wanted, `${kind} ${every}`);
			assert.deepEqual(
				valuesOf(column.slice(1, 300).filter(mask.subarray(1), rows.length - (mask[0] ? 1 : 0))),
				wanted.slice(mask[0] ? 1 : 0),
			);
			assert.deepEqual(valuesOf(column.gather(Int32Array.from(rows))), wanted);
		}
		const zero = kind === "u64" || kind === "i64" ? 0n : 0;
		assert.deepEqual(valuesOf(column.gather(Int32Array.of(3, -1, 0))), [all[3], zero, all[0]]);
	}
});

test("numbers of all kinds are added from other columns", () => {
	for (const kind of kinds) {
		const column = make(kind);
		const builder = new VectorBuilder(kind, 1);
		for (let row = 0; row < column.size; row += 7) builder.appendFrom(column, row);
		builder.appendRange(column, 10, 20);
		builder.appendDefault();
		builder.appendFrom(column.slice(5, 9), 2);
		const all = valuesOf(column);
		const zero = kind === "u64" || kind === "i64" ? 0n : 0;
		assert.deepEqual(valuesOf(builder.finish()), [...all.filter((_, row) => row % 7 === 0), ...all.slice(10, 20), zero, all[7]]);
	}
});

test("a mask that has too few or too many rows does no harm", () => {
	const column = make("u32");
	assert.equal(column.filter(new Uint8Array(300), 100).size, 100);
	assert.equal(column.filter(new Uint8Array(300).fill(1), 100).size, 100);
});

test("set bytes are counted wherever they are", () => {
	const mask = Uint8Array.from({ length: 700 }, (_, i) => (i % 3 === 0 ? 0 : (i * 77) & 255));
	for (const [start, end] of [
		[0, 700],
		[1, 700],
		[2, 40],
		[3, 698],
		[5, 6],
		[7, 7],
	] as const) {
		const expected = mask.subarray(start, end).filter((byte) => byte !== 0).length;
		assert.equal(countSet(mask, start, end), expected);
		assert.equal(countSet(mask.subarray(start, end)), expected);
	}
});

test("every byte but 0 is set", () => {
	assert.deepEqual(
		Array.from({ length: 256 }, (_, byte) => isSet(byte)),
		Array.from({ length: 256 }, (_, byte) => (byte === 0 ? 0 : 1)),
	);
});
