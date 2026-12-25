import assert from "node:assert/strict";
import { test } from "node:test";
import { ByteReader, ByteWriter } from "../../src/common/bytes.ts";
import { type Combination, difference, intersection, RoaringBitmap, symmetricDifference, union } from "../../src/common/roaring.ts";

function bitmapOf(numbers: Iterable<number>): RoaringBitmap {
	const result = new RoaringBitmap(false);
	for (const number of numbers) result.add(0, number);
	return result;
}

function numbersOf(bitmap: RoaringBitmap): number[] {
	const result: number[] = [];
	bitmap.visit((_high, low) => {
		result.push(low >>> 0);
		return true;
	});
	return result;
}

/** Numbers of all kinds: single ones, whole ranges, and many that lie close to each other. */
function* sample(seed: number): Generator<number> {
	let state = seed;
	const next = (most: number): number => {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0;
		return (state >>> 8) % most;
	};
	for (let i = 0; i < 50; i++) yield next(0xffffff) * 250;
	for (let i = 0; i < 9000; i++) yield 65536 + next(65536);
	for (let i = next(1000); i < 6000; i++) yield 3 * 65536 + i;
}

const sorted = (numbers: Iterable<number>): number[] => [...new Set(numbers)].sort((a, b) => a - b);

test("bitmaps are sets of numbers in their order", () => {
	const numbers = [...sample(1)];
	const bitmap = bitmapOf(numbers);
	const expected = sorted(numbers);
	assert.deepEqual(numbersOf(bitmap), expected);
	assert.equal(bitmap.size, expected.length);
	assert.equal(bitmap.least().low >>> 0, expected[0]);
	assert.equal(bitmap.greatest().low >>> 0, expected.at(-1));
	assert.equal(bitmap.has(0, expected[7]!), true);
	assert.equal(bitmap.remove(0, expected[7]!), true);
	assert.equal(bitmap.has(0, expected[7]!), false);
	assert.equal(bitmap.size, expected.length - 1);
});

test("combinations of bitmaps", () => {
	const [a, b] = [new Set(sample(2)), new Set(sample(3))];
	const [left, right] = [bitmapOf(a), bitmapOf(b)];
	const combined = (combination: Combination) => numbersOf(RoaringBitmap.combine(left, right, combination));
	assert.deepEqual(combined(union), sorted([...a, ...b]));
	assert.deepEqual(combined(intersection), sorted([...a].filter((number) => b.has(number))));
	assert.deepEqual(combined(difference), sorted([...a].filter((number) => !b.has(number))));
	assert.deepEqual(combined(symmetricDifference), sorted([...a, ...b].filter((number) => a.has(number) !== b.has(number))));
});

test("bitmaps are written and read", () => {
	const bitmap = bitmapOf(sample(4));
	const output = new ByteWriter();
	bitmap.write(output);
	assert.equal(output.copy().length, bitmap.byteSize);
	assert.deepEqual(numbersOf(RoaringBitmap.read(new ByteReader(output.copy()), false)), numbersOf(bitmap));
});

test("numbers of 64 bits", () => {
	const bitmap = new RoaringBitmap(true);
	for (const [high, low] of [[4294967295, 4294967295] as const, [0, 5] as const, [1, 0] as const, [0, 3] as const]) bitmap.add(high, low);
	const output = new ByteWriter();
	bitmap.write(output);
	const seen: string[] = [];
	RoaringBitmap.read(new ByteReader(output.copy()), true).visit((high, low) => seen.push(`${high >>> 0}:${low >>> 0}`) > 0);
	assert.deepEqual(seen, ["0:3", "0:5", "1:0", "4294967295:4294967295"]);
});

test("runs are read", () => {
	const output = new ByteWriter();
	output.u32(12347);
	output.raw(new Uint8Array([1]));
	for (const half of [0, 4, 2, 10, 2, 20, 1]) output.u16(half);
	assert.deepEqual(numbersOf(RoaringBitmap.read(new ByteReader(output.copy()), false)), [10, 11, 12, 20, 21]);
});
