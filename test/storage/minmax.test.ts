import assert from "node:assert/strict";
import { test } from "node:test";
import { ColumnVector } from "../../src/columns/index.ts";
import { extremes } from "../../src/storage/mergetree/minmax.ts";

test("the least and the greatest of 64-bit integers", () => {
	const edges = [0n, 1n, -1n, 2n ** 31n, 2n ** 32n - 1n, 2n ** 32n, -(2n ** 32n), -(2n ** 32n) - 1n, 2n ** 63n - 1n, -(2n ** 63n)];
	const isLess = (a: bigint, b: bigint): boolean => a < b;
	for (let round = 0; round < 500; round++) {
		const size = 1 + (round % 7);
		const values = Array.from({ length: size }, (_, i) => edges[(round * (i + 3) + ((round * i) >> 3)) % edges.length]!);
		for (const [kind, data] of [
			["i64", BigInt64Array.from(values)],
			["u64", BigUint64Array.from(values)],
		] as const) {
			const all: readonly bigint[] = [...data];
			const least = all.reduce((a, b) => (isLess(b, a) ? b : a));
			const greatest = all.reduce((a, b) => (isLess(a, b) ? b : a));
			assert.deepEqual(extremes(new ColumnVector(kind, data)), [least, greatest], `${kind} ${all}`);
		}
	}
});
