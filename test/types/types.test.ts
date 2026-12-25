import "../../src/aggregates/index.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { subcolumnsHere, typeNameHere } from "../../conformance/types-locally.ts";
import { ByteReader, ByteWriter } from "../../src/common/bytes.ts";
import { decodeDataType, encodeDataType } from "../../src/serialization/binary-types.ts";
import { parseType, tryLeastSupertype } from "../../src/types/index.ts";
import { findSubcolumn, getSubcolumn } from "../../src/types/subcolumns.ts";

// Made by `node conformance/types.ts --save=test/types/types.jsonl` with the answers of a real Proton.
const lines = readFileSync(new URL("types.jsonl", import.meta.url), "utf8")
	.trimEnd()
	.split("\n")
	.map((line) => JSON.parse(line) as [kind: "name" | "subcolumns", type: string, answer: string]);

test("names of types and errors of wrong ones are those of Proton", () => {
	for (const [kind, type, answer] of lines) if (kind === "name") assert.equal(typeNameHere(type), answer, type);
});

test("subcolumns are those of Proton", () => {
	for (const [kind, type, answer] of lines) if (kind === "subcolumns") assert.equal(subcolumnsHere(type), answer, type);
});

const valid = lines.filter(([kind, , answer]) => kind === "name" && !/^\d+ /.test(answer)).map(([, , answer]) => answer);

test("types survive their binary form", () => {
	for (const name of valid) {
		const type = parseType(name);
		const output = new ByteWriter();
		encodeDataType(type, output);
		const input = new ByteReader(output.copy());
		assert.equal(decodeDataType(input).name, name);
		assert.ok(input.atEnd, name);
	}
});

test("types are equal to themselves, and some to others", () => {
	for (const name of valid) assert.ok(parseType(name).equals(parseType(name)), name);
	const areEqual = (one: string, other: string): boolean => parseType(one).equals(parseType(other));
	// A time zone and a name for a number make no other type.
	assert.ok(areEqual("datetime", "datetime('UTC')"));
	assert.ok(areEqual("bool", "uint8"));
	assert.ok(!areEqual("datetime64(3)", "datetime64(4)"));
	assert.ok(!areEqual("tuple(a int8)", "tuple(b int8)"));
	assert.ok(!areEqual("array(int8)", "array(nullable(int8))"));
	assert.ok(!areEqual("json(a int8)", "json"));
});

test("a type is the supertype of itself", () => {
	for (const name of valid) assert.equal(tryLeastSupertype([parseType(name), parseType(name)])?.name, name);
});

test("subcolumns take values out of columns", () => {
	const type = parseType("tuple(a array(nullable(int8)), b map(string, int8))");
	const builder = type.builder();
	builder.append([[1, null], [["k", 5]]]);
	builder.append([[], []]);
	const column = builder.finish();
	const values = (name: string): unknown[] => getSubcolumn(type, name).extract(column).toArray();
	assert.deepEqual(values("a.size0"), [2n, 0n]);
	assert.deepEqual(values("a.null"), [[0, 1], []]);
	assert.deepEqual(values("b.keys"), [["k"], []]);
	assert.deepEqual(values("b.values"), [[5], []]);
	assert.equal(findSubcolumn(type, "c"), undefined);
});
