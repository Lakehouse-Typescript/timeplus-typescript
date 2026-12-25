/** `top_k_exact` over numbers, which are only put in order when somebody asks. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AllCounters, areNumberKeys, type Count, keysOf, type NumberKeys, newKey } from "../../src/aggregates/counters.ts";
import { NumberCounters } from "../../src/aggregates/number-counters.ts";
import { ByteReader, ByteWriter } from "../../src/common/bytes.ts";
import { parseType } from "../../src/types/index.ts";

type State = AllCounters | NumberCounters;

function numberKeys(name: string): NumberKeys {
	const keys = keysOf(parseType(name), /^(date|datetime)$/);
	assert.ok(areNumberKeys(keys));
	return keys;
}

/** The same rows in the list that is always in order and in the other one. */
function both(keys: NumberKeys, rows: readonly (readonly [low: number, top: number, count: Count])[]): [AllCounters, NumberCounters] {
	const sorted = new AllCounters(keys, 1e6);
	const quick = new NumberCounters(keys, 1e6);
	const key = newKey();
	for (const [low, top, count] of rows) {
		keys.load(low, top, key);
		sorted.insert(key, count, 0);
		quick.add(low, top, count);
	}
	return [sorted, quick];
}

function bytesOf(state: State): Uint8Array {
	const output = new ByteWriter();
	state.write(output);
	return output.view().slice();
}

function topOf(state: State, type: string, count: number): string[] {
	const values = parseType(type).builder(0);
	const counts = parseType("uint64").builder(0);
	state.appendTop(count, values, counts);
	const [keys, times] = [values.finish(), counts.finish()];
	return Array.from({ length: keys.size }, (_, i) => `${keys.get(i)}: ${times.get(i)}`);
}

/** Rows in an order that looks random, with more of the small numbers. */
const rowsOf = (count: number, range: number, salt: number): [number, number, number][] =>
	Array.from({ length: count }, (_, i) => {
		const hash = Math.imul(i + salt, 0x9e3779b1) >>> 0;
		return [(hash >>> 7) % (1 + ((hash >>> 20) % range)), i % 3 === 0 ? -(hash & 1) : 0, hash % 4];
	});

test("values come in the same order as in a list that is always sorted", () => {
	const keys = numberKeys("int64");
	for (const range of [5, 100, 3000]) {
		const [sorted, quick] = both(keys, rowsOf(5000, range, 1));
		for (const count of [1, 10, 100]) assert.deepEqual(topOf(quick, "int64", count), topOf(sorted, "int64", count));
		assert.deepEqual(bytesOf(quick), bytesOf(sorted));
		const [others, more] = both(keys, rowsOf(1000, range, 77));
		const before = quick.clone();
		sorted.merge(others);
		quick.merge(more);
		assert.deepEqual(bytesOf(quick), bytesOf(sorted));
		assert.notDeepEqual(bytesOf(before), bytesOf(quick));
		assert.deepEqual(bytesOf(new NumberCounters(keys, 1e6).read(new ByteReader(bytesOf(quick)))), bytesOf(sorted));
	}
});

test("both zeros are one value, and so is each kind of nan", () => {
	const [zero, nan] = [-2147483648, 0x7ff80000];
	const [sorted, quick] = both(numberKeys("float64"), [
		[0, zero, 1],
		[0, nan, 1],
		[0, 0, 1],
		[1, nan, 1],
		[0, nan, 2],
	]);
	assert.deepEqual(topOf(quick, "float64", 5), ["NaN: 3", "0: 2", "NaN: 1"]);
	assert.deepEqual(bytesOf(quick), bytesOf(sorted));
});

test("counts above 53 bits and states with errors", () => {
	const keys = numberKeys("uint8");
	const rows = [
		[1, 0, 1],
		[2, 0, 2 ** 53 - 1],
		[2, 0, 5],
		[1, 0, 2],
		[3, 0, 1n << 63n],
		[3, 0, 1n << 63n],
	] as const;
	const [sorted, quick] = both(keys, rows);
	assert.deepEqual(topOf(quick, "uint8", 5), topOf(sorted, "uint8", 5));
	// each value with its count and error, and one of them twice
	const state = Uint8Array.of(4, 7, 1, 1, 8, 1, 0, 7, 3, 0, 9, 1, 1);
	const read = new NumberCounters(keys, 1e6).read(new ByteReader(state));
	assert.deepEqual(bytesOf(read), bytesOf(new AllCounters(keys, 1e6).read(new ByteReader(state))));
	sorted.merge(new AllCounters(keys, 1e6).read(new ByteReader(state)));
	quick.merge(read);
	assert.deepEqual(bytesOf(quick), bytesOf(sorted));
});

test("there is a limit for the bytes of the values", () => {
	const quick = new NumberCounters(numberKeys("uint32"), 12);
	for (const value of [1, 2, 3, 1, 2, 3]) quick.add(value, 0, 1);
	assert.throws(() => quick.add(4, 0, 1), /top_k_exact reached maxium memory/);
});
