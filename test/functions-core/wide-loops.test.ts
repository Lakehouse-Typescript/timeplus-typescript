import assert from "node:assert/strict";
import { test } from "node:test";
import { ColumnConst, ColumnWide } from "../../src/columns/index.ts";
import { compareWords, hasOverflow, runWide } from "../../src/functions/core/wide-loops.ts";

const edges = (bits: number): bigint[] => {
	const powers = [0, 1, 31, 32, 33, 63, 64, 65, 95, 96, 127, 128, 129, 191, 192, 193, 254].filter((power) => power < bits - 1);
	const near = powers.flatMap((power) => [(1n << BigInt(power)) - 1n, 1n << BigInt(power), (1n << BigInt(power)) + 1n]);
	const most = (1n << BigInt(bits - 1)) - 1n;
	return [...near, ...near.map((value) => -value), most, -most, -most - 1n, 0x123456789abcdef0fedcba98765432n, -(3n ** 70n)];
};

for (const kind of ["i128", "i256"] as const) {
	const bits = kind === "i128" ? 128 : 256;
	const values = edges(bits);
	const wrap = (value: bigint) => BigInt.asIntN(bits, value);
	const left = values.flatMap((value) => values.map(() => value));
	const right = values.flatMap(() => values);
	const a = ColumnWide.of(kind, left);
	const b = ColumnWide.of(kind, right);

	test(`plus, minus and multiply of ${kind} keep the low bits`, () => {
		const operations = {
			plus: (x: bigint, y: bigint) => x + y,
			minus: (x: bigint, y: bigint) => x - y,
			multiply: (x: bigint, y: bigint) => x * y,
		};
		for (const [name, compute] of Object.entries(operations)) {
			const result = runWide(name as "plus", a, b, kind, left.length);
			for (let row = 0; row < left.length; row++) {
				assert.equal(result.get(row), wrap(compute(left[row]!, right[row]!)), `${name}(${left[row]}, ${right[row]})`);
			}
		}
	});

	test(`constants of ${kind} on either side`, () => {
		const constant = new ColumnConst(ColumnWide.of(kind, [-(7n ** 40n)]), left.length);
		assert.deepEqual(runWide("minus", constant, b, kind, left.length).get(5), wrap(-(7n ** 40n) - right[5]!));
		assert.deepEqual(runWide("multiply", a, constant, kind, left.length).get(500), wrap(left[500]! * -(7n ** 40n)));
	});

	test(`overflow of ${kind} is found`, () => {
		for (const [row, x] of left.entries()) {
			const y = right[row]!;
			const [one, other] = [ColumnWide.of(kind, [x]), ColumnWide.of(kind, [y])];
			assert.equal(hasOverflow("plus", one, other, runWide("plus", one, other, kind, 1)), wrap(x + y) !== x + y);
			assert.equal(hasOverflow("minus", one, other, runWide("minus", one, other, kind, 1)), wrap(x - y) !== x - y);
		}
	});

	test(`order of ${kind}`, () => {
		const orders = compareWords(a, false, b, false, left.length);
		for (let row = 0; row < left.length; row++) assert.equal(orders[row], left[row]! < right[row]! ? -1 : left[row] === right[row] ? 0 : 1);
	});
}
