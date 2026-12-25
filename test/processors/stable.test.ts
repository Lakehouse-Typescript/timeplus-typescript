/** Sorting by several columns, and merging of sorted runs: equal rows stay in the order in which they came. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Column, ColumnNullable, ColumnString, ColumnVector } from "../../src/columns/index.ts";
import type { SortKey } from "../../src/processors/sort/compare.ts";
import { mergeRuns, SortKeys } from "../../src/processors/sort/merge-runs.ts";
import { stableOrder } from "../../src/processors/sort/stable.ts";
import { types } from "../../src/types/index.ts";

/** Numbers that look random, but are the same each time. */
const mixed = (row: number, end: number): number => ((Math.imul(row + 1, 2654435761) >>> 0) / 2 ** 32) * end;

/** A column for some whole numbers, and what stands for each of them in a plain comparison. */
interface Kind {
	readonly make: (values: readonly number[]) => Column;
	readonly plain: (value: number) => number | string;
}

const numbers: Kind = { make: (values) => new ColumnVector("u32", Uint32Array.from(values)), plain: Number };
const floats: Kind = {
	make: (values) =>
		new ColumnVector(
			"f64",
			Float64Array.from(values, (value) => (value === 7 ? Number.NaN : (value - 50) / 3)),
		),
	plain: (value) => (value === 7 ? Number.MAX_VALUE : value),
};
const texts: Kind = { make: (values) => ColumnString.of(values.map((value) => `https://example.com/${value}`)), plain: String };
/** Texts that end with a zero, which is more than nothing. */
const zeros: Kind = { make: (values) => ColumnString.of(values.map((value) => "\0".repeat(value))), plain: Number };
const nulls: Kind = {
	make: (values) =>
		new ColumnNullable(
			ColumnString.of(values.map(String)),
			Uint8Array.from(values, (value) => Number(value % 5 === 0)),
		),
	plain: (value) => (value % 5 === 0 ? "null" : String(value)),
};

interface Key {
	readonly values: readonly number[];
	readonly kind: Kind;
	readonly direction: 1 | -1;
}

const sortKeys = (keys: readonly Key[], rows?: readonly number[]): SortKey[] =>
	keys.map(({ values, kind, direction }) => ({
		column: kind.make(rows ? rows.map((row) => values[row]!) : values),
		direction,
		nullsDirection: 1,
	}));

/** The order that a plain sort gives. */
function expected(keys: readonly Key[], rows: readonly number[]): number[] {
	const compare = ({ values, kind, direction }: Key, a: number, b: number): number => {
		const [x, y] = [kind.plain(values[a]!), kind.plain(values[b]!)];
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
		{ values: steps(100), kind: numbers, direction: 1 },
		{ values: random(20), kind: numbers, direction: -1 },
	],
	"in order by the first two": [
		{ values: steps(300), kind: texts, direction: 1 },
		{ values: steps(50), kind: numbers, direction: 1 },
		{ values: random(1000), kind: texts, direction: 1 },
	],
	"few values": [
		{ values: random(3), kind: texts, direction: -1 },
		{ values: random(4, 7), kind: numbers, direction: 1 },
	],
	"one text": [{ values: random(100_000), kind: texts, direction: 1 }],
	"more than one number can have": [
		{ values: random(12), kind: nulls, direction: -1 },
		{ values: random(11, 3), kind: floats, direction: 1 },
		{ values: random(12, 5), kind: zeros, direction: -1 },
		{ values: random(3, 7), kind: numbers, direction: 1 },
	],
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

test("only rows whose keys are all of their columns are the same if they are equal", () => {
	const header = [
		{ name: "a", type: types.string },
		{ name: "b", type: types.uint8 },
	];
	const order = ["b", "a"].map((name) => ({ name, direction: 1, nullsDirection: 1 }) as const);
	assert.equal(new SortKeys(order, header).haveAll, true);
	assert.equal(new SortKeys(order.slice(1), header).haveAll, false);
	// 0 and -0 are equal.
	assert.equal(new SortKeys(order, [header[0]!, { name: "b", type: types.float64 }]).haveAll, false);
});
