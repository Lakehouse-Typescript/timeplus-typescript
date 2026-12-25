import assert from "node:assert/strict";
import { test } from "node:test";
import { type RadixKeys, radixSort, radixSortInSteps } from "../../src/processors/sort/radix.ts";

const numbers = (size: number, value: (row: number) => number): Uint32Array => new Uint32Array(size).map((_, row) => value(row));

/** Rows go up by their keys, and those with equal keys by their numbers. */
function assertSorted(order: Uint32Array, { low, high }: RadixKeys): void {
	const seen = new Uint8Array(order.length);
	for (let i = 0; i < order.length; i++) {
		const row = order[i]!;
		seen[row] = 1;
		if (i === 0) continue;
		const last = order[i - 1]!;
		const difference = (high ? high[row]! - high[last]! : 0) || low[row]! - low[last]! || row - last;
		if (difference <= 0) assert.fail(`row ${last} before row ${row}`);
	}
	assert.ok(!seen.includes(0));
}

test("rows of any number are sorted by the bits that differ", () => {
	for (const size of [1, 33, 700, 5000]) {
		for (const keys of [
			{ low: numbers(size, (row) => (row * 2654435761) >>> 0), high: undefined },
			{ low: numbers(size, (row) => row % 7), high: numbers(size, (row) => (row % 3) * 2 ** 31) },
			{ low: numbers(size, () => 5), high: undefined },
			{ low: numbers(size, (row) => (row * 40503) >>> 0), high: numbers(size, (row) => (row * 2654435761) >>> 12) },
			// The upper bits are the same in many rows, and in few.
			{ low: numbers(size, (row) => (row * 2654435761) >>> 0), high: numbers(size, (row) => (row % 7) * 2 ** 29) },
			{ low: numbers(size, (row) => (row * 2654435761) >>> 3), high: numbers(size, (row) => ((row >> 2) * 40503) >>> 0) },
			{ low: numbers(size, (row) => row % 2), high: numbers(size, (row) => ((row % 300) * 2654435761) >>> 0) },
		]) {
			const order = numbers(size, (row) => row);
			radixSort(order, 0, size, keys);
			assertSorted(order, keys);
		}
	}
});

test("a sort of many rows has breaks", () => {
	const size = 1_050_000;
	const keys = { low: numbers(size, (row) => row % 2), high: numbers(size, (row) => (Math.floor(row / 3) * 2654435761) >>> 0) };
	const order = numbers(size, (row) => row);
	let breaks = 0;
	for (const _ of radixSortInSteps(order, 0, size, keys)) breaks++;
	assert.ok(breaks >= 10, `${breaks} breaks`);
	assertSorted(order, keys);
});
