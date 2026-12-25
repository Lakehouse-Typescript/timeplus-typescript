/** Sets of different values take whole blocks at once, and must become the same as with one row after the other. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createGroups } from "../../src/aggregates/index.ts";
import type { Value } from "../../src/columns/index.ts";
import { columnOf, functionOf, stateOf } from "./samples.ts";

const ROWS = 6000;
const numbers = Array.from({ length: ROWS }, (_, i) => (i % 5 === 0 ? 0 : Math.imul(i >> 1, 2654435761) >>> 0) % 40_000);

const samples: readonly (readonly [call: string, type: string, values: readonly Value[]])[] = [
	["unique_exact", "uint8", numbers.map((value) => value & 0xff)],
	["unique_exact", "int32", numbers.map((value) => value - 20_000)],
	["unique_exact", "uint64", numbers.map((value) => BigInt(value) << 30n)],
	["unique_exact", "uint64", numbers.map((value) => BigInt(value) + 3_000_000_000n)],
	["unique_exact", "uint32", numbers.map((value, i) => (i < 4500 ? value : Math.imul(value, 104729) >>> 0))],
	["unique_exact", "uint64", numbers.map((value, i) => (i < 3000 ? BigInt(value) : -BigInt(value)))],
	["unique_exact", "float64", numbers.map((value) => (value % 7 === 0 ? -0 : value / 4))],
	["unique_exact", "string", numbers.map((value) => (value === 0 ? "" : `text ${value}`))],
	["unique_exact", "uuid", numbers.map((value) => BigInt(value) << 70n)],
	["unique", "uint64", numbers.map(BigInt)],
];

for (const [call, type, values] of samples) {
	test(`${call} of ${type}`, () => {
		const aggregate = functionOf([call, [type], values]);
		const columns = [columnOf(aggregate.argumentTypes[0]!, values)];
		const groups = createGroups(aggregate);
		const single = aggregate.create();
		for (let row = 0; row < ROWS; row++) aggregate.add(single, columns, row);
		// With many rows at first, or not.
		for (const [group, ends] of [
			[0, [1, 700, 3500, ROWS]],
			[1, [2000, 2100, 5000, ROWS]],
		] as const) {
			groups.ensure(group + 1);
			let start = 0;
			for (const end of ends) {
				groups.addToOne(group, columns, start, end);
				start = end;
			}
			assert.equal(stateOf(aggregate, groups.get(group)), stateOf(aggregate, single));
		}
	});
}

test("rows cannot be taken out again", () => {
	for (const type of ["uint32", "string", "uuid"]) {
		const aggregate = functionOf(["unique_exact", [type], []]);
		const groups = createGroups(aggregate);
		groups.ensure(1);
		const columns = [columnOf(aggregate.argumentTypes[0]!, type === "string" ? ["a", "a"] : type === "uuid" ? [1n, 1n] : [1, 1])];
		assert.throws(() => groups.addToOne(0, columns, 0, 2, Int8Array.of(1, -1)), /Method negate is not supported for unique_exact/);
	}
});
