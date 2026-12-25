import assert from "node:assert/strict";
import { test } from "node:test";
import { quotientUnsigned, remainderUnsigned } from "../../src/functions/core/arithmetic-loops.ts";

const edges = [
	1n,
	2n,
	7n,
	1000n,
	2n ** 32n,
	2n ** 62n - 1n,
	2n ** 62n,
	2n ** 63n - 1n,
	2n ** 63n,
	2n ** 63n + 1n,
	2n ** 64n - 2n,
	2n ** 64n - 1n,
];

test("unsigned numbers of 64 bits are divided exactly, however large they are", () => {
	const numbers = [0n, ...edges, 12345678901234567890n, 9999999999999999999n];
	for (const divisor of [...edges, 1000000n, 2n ** 21n - 1n, 2n ** 21n, 2n ** 21n + 1n]) {
		// The first time all numbers are small, and there is a quicker way for them.
		for (const list of [numbers.filter((value) => value < 2n ** 63n), numbers]) {
			const a = new BigInt64Array(BigUint64Array.from(list).buffer);
			const b = new BigInt64Array(new BigUint64Array(list.length).fill(divisor).buffer);
			const [quotients, rests] = [new BigUint64Array(list.length), new BigUint64Array(list.length)];
			quotientUnsigned(a, b, new BigInt64Array(quotients.buffer), list.length);
			remainderUnsigned(a, b, new BigInt64Array(rests.buffer), list.length);
			assert.deepEqual(
				[...quotients],
				list.map((value) => value / divisor),
				`quotients by ${divisor}`,
			);
			assert.deepEqual(
				[...rests],
				list.map((value) => value % divisor),
				`rests by ${divisor}`,
			);
		}
	}
});
