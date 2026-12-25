import assert from "node:assert/strict";
import { test } from "node:test";
import { type Column, ColumnNullable, ColumnVector } from "../../src/columns/index.ts";
import { createKeySet } from "../../src/interpreter/key-set.ts";

let seed = 11;
function random(below: number): number {
	seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
	return Math.floor((seed / 2 ** 32) * below);
}

let up = 1000n;
let down = 4_000_000_000n;

const numbers = {
	"numbers one behind the other": () => up++,
	"numbers one before the other": () => down--,
	"few numbers close to each other": () => BigInt(random(3000)),
	"numbers close to each other, far from zero": () => 4_000_000_000n + BigInt(random(100_000)),
	"numbers far from each other": () => BigInt(random(2 ** 31)) * 5n,
	"numbers around zero": () => BigInt(random(2000) - 1000),
	"large numbers with equal halves": () => (BigInt(random(3)) << 32n) + BigInt(random(500)),
};

for (const [name, give] of Object.entries(numbers)) {
	test(`sets of ${name}`, () => {
		const make = (rows: number): readonly [Column, readonly unknown[]][] => {
			const values = Array.from({ length: rows }, give);
			const nulls = Uint8Array.from(values, () => (random(10) === 0 ? 1 : 0));
			const narrow = new ColumnVector(
				"i32",
				Int32Array.from(values, (value) => Number(BigInt.asIntN(32, value))),
			);
			return [
				[new ColumnVector("i64", BigInt64Array.from(values)), values],
				[narrow, values.map((value) => BigInt.asIntN(32, value))],
				[new ColumnNullable(narrow, nulls), values.map((value, i) => (nulls[i] === 1 ? null : BigInt.asIntN(32, value)))],
			];
		};
		for (const kind of [0, 1, 2]) {
			const [set, known] = [createKeySet([make(1)[kind]![0]]), new Set<unknown>()];
			for (const rows of [1, 40, 5000, 700]) {
				const [column, values] = make(rows)[kind]!;
				const skip = rows === 700 ? Uint8Array.from(values, () => random(2)) : undefined;
				const added = new Uint8Array(rows);
				set.insert([column], rows, skip, added);
				const expected = values.map((value, i) => {
					const isNew = !skip?.[i] && !known.has(value);
					if (isNew) known.add(value);
					return isNew ? 1 : 0;
				});
				assert.deepEqual([...added], expected);
				assert.equal(set.size, known.size);
				const [other, wanted] = make(3000)[kind]!;
				const found = new Uint8Array(3000).fill(7);
				set.find([other], 3000, found);
				assert.deepEqual(
					[...found],
					wanted.map((value) => (known.has(value) ? 1 : 0)),
				);
			}
		}
	});
}
