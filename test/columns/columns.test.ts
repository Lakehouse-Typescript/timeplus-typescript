import assert from "node:assert/strict";
import { test } from "node:test";
import {
	appendMany,
	type Column,
	ColumnConst,
	ColumnLowCardinality,
	ColumnNullable,
	ColumnString,
	concatColumns,
	type Value,
} from "../../src/columns/index.ts";
import { ByteReader } from "../../src/common/bytes.ts";
import { Settings } from "../../src/common/settings.ts";
import { formatSettingsFrom, getSerialization } from "../../src/serialization/index.ts";
import { parseType } from "../../src/types/index.ts";

const settings = formatSettingsFrom(new Settings());

/** Texts of values for types of every kind of column. */
const samples: Record<string, string[]> = {
	uint8: ["1", "0", "255", "7"],
	int16: ["-5", "0", "300", "-32768"],
	uint32: ["4294967295", "0", "12"],
	int64: ["-9223372036854775808", "0", "9007199254740993"],
	int128: ["-170141183460469231731687303715884105728", "0", "5"],
	uint256: ["115792089237316195423570985008687907853269984665640564039457584007913129639935", "0", "3"],
	float32: ["1.5", "nan", "-inf", "0"],
	float64: ["-1e300", "nan", "0", "0.1"],
	string: ["", "a", "longer text", "ab"],
	"fixed_string(3)": ["abc", "", "z"],
	"array(int32)": ["[]", "[1,2,3]", "[0]", "[1,2]"],
	"array(array(string))": ["[]", "[['a'],[]]", "[[],['b','c']]"],
	"tuple(a int8, b string)": ["(0,'')", "(1,'x')", "(1,'w')"],
	"map(string, uint64)": ["{}", "{'a':1,'b':2}", "{'a':1}"],
	"nullable(int32)": ["\\N", "5", "0"],
	"nullable(string)": ["\\N", "", "x"],
	"low_cardinality(string)": ["", "a", "b", "a"],
	"low_cardinality(nullable(string))": ["\\N", "", "b"],
	"variant(int32, string)": ["\\N", "5", "text", "0"],
	dynamic: ["\\N", "5", "text", "[1,2]", "2020-01-01"],
	json: ["{}", '{"a":1,"b":{"c":"x"}}', '{"a":[1,2]}'],
	"json(a int32)": ["{}", '{"a":3}', '{"b":true}'],
};

function columnOf(name: string, texts: readonly string[]): Column {
	const type = parseType(name);
	const builder = type.builder();
	for (const text of texts) {
		getSerialization(type).readText("escaped", new ByteReader(new TextEncoder().encode(text)), builder, settings);
	}
	return builder.finish();
}

const rowsOf = <T>(list: readonly T[], rows: Iterable<number>): T[] => Array.from(rows, (row) => list[row]!);

for (const [name, texts] of Object.entries(samples)) {
	const many = Array.from({ length: 40 }, (_, i) => texts[(i * 7 + (i >> 2)) % texts.length]!);
	const column = columnOf(name, many);
	const values = column.toArray();
	const same = (given: Column, wanted: readonly Value[], what: string): void => {
		assert.equal(given.size, wanted.length, what);
		assert.deepEqual(given.toArray(), wanted, what);
	};

	test(`${name}: rows can be taken out`, () => {
		same(column.slice(5, 23), values.slice(5, 23), "slice");
		same(column.slice(5, 23).slice(2, 9), values.slice(7, 14), "slice of a slice");
		const mask = Uint8Array.from(values, (_, i) => ((i * 5) % 3) & 1);
		const kept = values.filter((_, i) => mask[i] === 1);
		same(column.filter(mask, kept.length), kept, "filter");
		same(column.filter(new Uint8Array(40), 0), [], "filter that takes nothing");
		const rows = Int32Array.from({ length: 60 }, (_, i) => (i * 17) % 40);
		same(column.gather(rows), rowsOf(values, rows), "gather");
		same(
			column.slice(3, 30).gather(rows.map((row) => row % 27)),
			rowsOf(
				values.slice(3, 30),
				rows.map((row) => row % 27),
			),
			"gather in a slice",
		);
		const counts = Array.from(values, (_, i) => i % 4);
		const offsets = new Uint32Array(41);
		counts.forEach((count, i) => {
			offsets[i + 1] = offsets[i]! + count;
		});
		const repeated = values.flatMap((value, i) => new Array<Value>(counts[i]!).fill(value));
		same(column.replicate(offsets), repeated, "replicate");
	});

	test(`${name}: defaults`, () => {
		const builder = column.builder();
		builder.appendDefault();
		const [usual] = builder.finish().toArray();
		same(column.gather(Int32Array.of(2, -1, 3)), [values[2]!, usual!, values[3]!], "gather with a negative row");
		assert.equal(column.gather(Int32Array.of(-1)).isDefaultAt(0), true);
		const defaults = values.map((_, i) => column.isDefaultAt(i));
		const texts = values.map((value) => stringOf(value));
		assert.deepEqual(
			defaults,
			texts.map((text) => text === stringOf(usual!)),
		);
	});

	test(`${name}: builders`, () => {
		const builder = column.builder(3);
		builder.appendRange(column, 4, 11);
		builder.appendFrom(column, 20);
		appendMany(builder, column, 3, 3);
		for (const value of values.slice(0, 5)) builder.append(value);
		builder.appendFrom(column, 1);
		assert.equal(builder.size, 17);
		builder.pop(2);
		const wanted = [...values.slice(4, 11), values[20]!, values[3]!, values[3]!, values[3]!, ...values.slice(0, 4)];
		same(builder.finish(), wanted, "all ways to append");
		assert.equal(builder.size, 0);
		builder.appendFrom(column, 6);
		same(builder.finish(), [values[6]!], "a builder can be used again");
		same(concatColumns([column.slice(0, 7), column.slice(0, 0), column.slice(7, 40)]), values, "concatColumns");
	});

	test(`${name}: constants`, () => {
		const constant = new ColumnConst(column.slice(8, 9), 5);
		same(constant.full(), new Array(5).fill(values[8]), "full");
		assert.ok(constant.isConst);
	});

	test(`${name}: comparisons`, () => {
		const other = column.gather(Int32Array.from({ length: 40 }, (_, i) => 39 - i));
		for (const nullsLast of [1, -1]) {
			for (let row = 0; row < 40; row++) {
				assert.equal(column.compare(row, column, row, nullsLast), 0);
				for (let i = 0; i < 40; i++) {
					const order = Math.sign(column.compare(row, other, i, nullsLast));
					const back = Math.sign(other.compare(i, column, row, nullsLast));
					// Objects have no order: they are equal or not.
					assert.equal(name.startsWith("json") ? back : -back + 0, order + 0, `${row} and ${i}`);
					if (stringOf(values[row]!) === stringOf(values[39 - i]!)) assert.equal(order, 0);
				}
			}
		}
	});
}

function stringOf(value: Value): string {
	return JSON.stringify(value, (_, part) => {
		if (typeof part === "bigint" || Number.isNaN(part) || Object.is(part, -0) || Math.abs(part) === Infinity) return `#${part}`;
		return part instanceof Map ? [...part] : part;
	});
}

test("null and nan stand where they are asked to", () => {
	const numbers = columnOf("nullable(float64)", ["\\N", "nan", "5"]);
	assert.ok(numbers.compare(0, numbers, 2, 1) > 0);
	assert.ok(numbers.compare(0, numbers, 2, -1) < 0);
	assert.ok(numbers.compare(1, numbers, 2, 1) > 0);
	assert.ok(numbers.compare(1, numbers, 2, -1) < 0);
});

test("texts are compared as bytes", () => {
	const texts = columnOf("string", ["a", "ab", "b", "\u00e9"]);
	const order = [3, 1, 2, 0].sort((a, b) => texts.compare(a, texts, b, 1));
	assert.deepEqual(order, [0, 1, 2, 3]);
});

test("constant texts become full columns", () => {
	for (const text of ["", "a", "abc"]) {
		for (const size of [0, 1, 2, 7, 1000]) {
			const column = new ColumnConst(ColumnString.of([text]), size).full();
			if (size !== 1) assert.equal(column.size, size);
			for (let row = 0; row < size; row++) assert.equal(column.get(row), text);
		}
	}
});

test("dictionaries of texts have each text once, in the order in which they come", () => {
	const words = Array.from({ length: 5000 }, (_, i) => (i % 3 === 0 ? "" : `w${(i * 7919) % 1000}`.repeat(1 + (i % 2))));
	const nulls = Uint8Array.from(words, (_, i) => (i % 11 === 0 ? 1 : 0));
	for (const column of [ColumnString.of(words), new ColumnNullable(ColumnString.of(words), nulls)]) {
		const { dictionary, indexes } = ColumnLowCardinality.encode(column);
		const values = Array.from(words, (_, row) => column.get(row));
		const different = [...new Set(values)];
		assert.deepEqual(
			Array.from({ length: dictionary.size }, (_, i) => dictionary.get(i)),
			different,
		);
		assert.deepEqual(
			Array.from(indexes, (index) => different[index]),
			values,
		);
	}
});
