/** Sorting by several columns, and merging of sorted runs: equal rows stay in the order in which they came. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Column, ColumnString, ColumnVector } from "../../src/columns/index.ts";
import type { SortKey } from "../../src/processors/sort/compare.ts";
import { mergeRuns } from "../../src/processors/sort/merge-runs.ts";
import { stableOrder } from "../../src/processors/sort/stable.ts";

/** Numbers that look random, but are the same each time. */
const mixed = (row: number, end: number): number => ((Math.imul(row + 1, 2654435761) >>> 0) / 2 ** 32) * end;

const numbers = (values: readonly number[]): Column => new ColumnVector("u32", Uint32Array.from(values));
const texts = (values: readonly number[]): Column => ColumnString.of(values.map((value) => `https://example.com/${value}`));

interface Key {
	readonly values: readonly number[];
	readonly make: (values: readonly number[]) => Column;
	readonly direction: 1 | -1;
}

const sortKeys = (keys: readonly Key[], rows?: readonly number[]): SortKey[] =>
	keys.map(({ values, make, direction }) => ({
		column: make(rows ? rows.map((row) => values[row]!) : values),
		direction,
		nullsDirection: 1,
	}));

/** The order that a plain sort gives. The texts have the same length for the same number of digits, so they are compared as texts. */
function expected(keys: readonly Key[], rows: readonly number[]): number[] {
	const compare = ({ values, make, direction }: Key, a: number, b: number): number => {
		const [x, y] = make === texts ? [String(values[a]), String(values[b])] : [values[a]!, values[b]!];
		return x === y ? 0 : x < y ? -direction : direction;
	};
	return rows.toSorted((a, b) => {
		for (const key of keys) {
			const result = compare(key, a, b);
			if (result !== 0) return result;
		}
		return rows.indexOf(a) - rows.indexOf(b);
	});
}

const ROWS = 1500;
const all = Array.from({ length: ROWS }, (_, row) => row);
const random = (end: number, factor = 1): number[] => all.map((row) => Math.floor(mixed(row * factor, end)));
const steps = (size: number): number[] => all.map((row) => Math.floor(row / size));

const cases: Readonly<Record<string, readonly Key[]>> = {
	"in order by the first column": [
		{ values: steps(100), make: numbers, direction: 1 },
		{ values: random(20), make: numbers, direction: -1 },
	],
	"in order by the first two": [
		{ values: steps(300), make: texts, direction: 1 },
		{ values: steps(50), make: numbers, direction: 1 },
		{ values: random(1000), make: texts, direction: 1 },
	],
	"few values": [
		{ values: random(3), make: texts, direction: -1 },
		{ values: random(4, 7), make: numbers, direction: 1 },
	],
	"one text": [{ values: random(100_000), make: texts, direction: 1 }],
};

for (const [name, keys] of Object.entries(cases)) {
	test(name, () => {
		assert.deepEqual(Array.from(stableOrder(sortKeys(keys), ROWS) ?? all), expected(keys, all));
		for (const sizes of [[1, 700, 5, 794], [750, 750], Array(150).fill(10), [1499, 1]]) {
			const runs: number[] = [];
			const ends: number[] = [];
			for (const size of sizes) runs.push(...expected(keys, all.slice(runs.length, ends[ends.push(runs.length + size) - 1])));
			for (const limit of [0, 40]) {
				const merging = mergeRuns(sortKeys(keys, runs), ends, limit);
				let step = merging.next();
				while (!step.done) step = merging.next();
				const merged = Array.from(step.value, (row) => runs[row]!);
				assert.deepEqual(merged, expected(keys, runs).slice(0, limit || ROWS), `runs of ${sizes.slice(0, 4)}, limit ${limit}`);
			}
		}
	});
}
