import assert from "node:assert/strict";
import { test } from "node:test";
import { type Column, type ColumnObject, type ColumnVariant, NameCounts } from "../../src/columns/index.ts";
import { stringToBytes } from "../../src/common/bstr.ts";
import { ByteReader, ByteWriter } from "../../src/common/bytes.ts";
import { Settings } from "../../src/common/settings.ts";
import { formatSettingsFrom, serializationOf } from "../../src/serialization/index.ts";
import { commonStructure, type DataType, parseType, withStructure } from "../../src/types/index.ts";

const settings = formatSettingsFrom(new Settings());

function columnOf(type: DataType, text: string, rows: number): Column {
	const builder = type.builder();
	for (let row = 0; row < rows; row++) serializationOf(type).parse("plain", new ByteReader(stringToBytes(text)), builder, settings, true);
	return builder.finish();
}

function textsOf(type: DataType, column: Column): string[] {
	return Array.from({ length: column.size }, (_, row) => {
		const output = new ByteWriter();
		serializationOf(type).writeText("plain", column, row, output, settings);
		return Buffer.from(output.copy()).toString();
	});
}

test("the paths with the most values keep a column of their own", () => {
	const type = parseType("json(max_dynamic_paths=2)");
	const lines = ['{"foo":1,"k1":2}', '{"foo":1,"k2":2}', '{"foo":1,"k3":[1,2]}'];
	const parts = lines.map((line, i) => columnOf(type, line, 10 * (i + 1)));
	const structure = commonStructure(type, parts) as ColumnObject;
	assert.equal(structure.size, 0);
	assert.deepEqual([...structure.dynamicPaths.keys()], ["foo", "k3"]);
	assert.deepEqual(structure.statistics?.values.get("foo"), 60);
	assert.deepEqual([...structure.statistics!.shared].sort(), [
		["k1", 10],
		["k2", 20],
	]);
	for (const [i, part] of parts.entries()) {
		const changed = withStructure(part, structure) as ColumnObject;
		assert.deepEqual([...changed.dynamicPaths.keys()], ["foo", "k3"]);
		assert.deepEqual(changed.statistics, structure.statistics);
		assert.deepEqual(textsOf(type, changed), textsOf(type, part));
		assert.equal(textsOf(type, changed)[0], lines[i]);
	}
});

test("so do the types of a dynamic column", () => {
	const type = parseType("dynamic(max_types=2)");
	const parts = ["1", "text", "2020-01-01"].map((text, i) => columnOf(type, text, 10 * (i + 1)));
	const structure = commonStructure(type, parts) as ColumnVariant;
	assert.deepEqual([...structure.types].sort(), ["date", "string"]);
	for (const part of parts) assert.deepEqual(textsOf(type, withStructure(part, structure)), textsOf(type, part));
	const first = withStructure(parts[0]!, structure) as ColumnVariant;
	assert.deepEqual(
		first.types.filter((_, i) => first.shared.has(i)),
		["int64"],
	);
});

test("columns inside of others are looked at too", () => {
	const type = parseType("array(json(max_dynamic_paths=1))");
	const parts = [columnOf(type, `['{"a":1}']`, 1), columnOf(type, `['{"b":1}','{"b":2,"a":3}']`, 1)];
	const structure = commonStructure(type, parts);
	for (const part of parts) assert.deepEqual(textsOf(type, withStructure(part, structure)), textsOf(type, part));
});

test("other types have no structure of their own", () => {
	const type = parseType("tuple(int8, string)");
	const column = columnOf(type, "(1,'a')", 2);
	assert.equal(commonStructure(type, [column]).size, 0);
	assert.deepEqual(textsOf(type, withStructure(column, commonStructure(type, [column]))), ["(1,'a')", "(1,'a')"]);
});

test("names of any length are counted in the order in which they came", () => {
	const counts = new NameCounts();
	const long = Array.from({ length: 300 }, (_, i) => `k${i}`.padEnd(20_000, "x"));
	for (let round = 0; round < 2; round++) for (const name of ["b", ...long, "a"]) counts.add(name, 1, 302);
	counts.add("c", 1, 302);
	counts.add("a", 5, 302);
	assert.equal(counts.size, 302);
	assert.deepEqual([...counts].slice(0, 2), [
		["b", 2],
		[long[0], 2],
	]);
	assert.deepEqual([...counts].at(-1), ["a", 7]);
});
