import "../../src/formats/inputs.ts";
import "../../src/formats/outputs.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { stringToBytes } from "../../src/common/bstr.ts";
import { ByteReader, ByteWriter } from "../../src/common/bytes.ts";
import { Settings } from "../../src/common/settings.ts";
import {
	canInferSchema,
	createOutput,
	findFormat,
	formatSettingsFrom,
	inferSchema,
	NativeReader,
	readBlocks,
	readBlocksSync,
} from "../../src/formats/index.ts";
import { getSerialization } from "../../src/serialization/index.ts";
import { ColumnSparsity } from "../../src/storage/mergetree/sparse.ts";
import { parseType } from "../../src/types/index.ts";

const settingsWith = (changes: Record<string, string> = {}) => {
	const settings = new Settings();
	for (const [name, value] of Object.entries(changes)) settings.set(name, value);
	return formatSettingsFrom(settings);
};
const headerOf = (columns: Record<string, string>) => Object.entries(columns).map(([name, type]) => ({ name, type: parseType(type) }));
const text = (data: string): Uint8Array => stringToBytes(data);

test("nested objects fill columns with a dot in their names", () => {
	// Proton itself crashes on this one, so this is what its source says.
	const settings = settingsWith({ input_format_import_nested_json: "1" });
	const header = headerOf({ "n.a": "int8", "n.b.c": "string", x: "int8" });
	const [result] = [...readBlocksSync("JSONEachRow", header, text('{"n":{"a":1,"b":{"c":"q"}},"x":2}\n{"x":3}'), settings)];
	assert.deepEqual(
		result!.block.columns.map(({ column }) => column.toArray()),
		[
			[1, 0],
			["q", ""],
			[2, 3],
		],
	);
});

test("cells that were not there are marked", () => {
	const header = headerOf({ a: "int8", b: "string", c: "nullable(int8)" });
	const read = (format: string, data: string) => {
		const [result] = [...readBlocksSync(format, header, text(data), settingsWith())];
		return header.map((_, column) => Array.from({ length: result!.block.rows }, (_, row) => result!.missing?.has(column, row) ?? false));
	};
	assert.deepEqual(read("JSONEachRow", '{"a":1}\n{"b":"x","c":null}'), [
		[false, true],
		[true, false],
		[true, false],
	]);
	assert.deepEqual(read("CSVWithNames", '"b"\n"x"\n'), [[true], [false], [true]]);
	assert.deepEqual(read("TSKV", "a=1\tb=x\n"), [[false], [false], [true]]);
});

test("big inputs come in blocks and in pieces", async () => {
	const rows = 10_000;
	const data = text(Array.from({ length: rows }, (_, i) => `${i}\ttext ${i}\n`).join(""));
	async function* chunks() {
		for (let at = 0; at < data.length; at += 1000) yield data.subarray(at, at + 1000);
	}
	const header = headerOf({ n: "uint32", s: "string" });
	const sizes: number[] = [];
	let next = 0;
	for await (const { block } of readBlocks("TSV", header, chunks(), settingsWith(), { pieceSize: 5000, maxRows: 300 })) {
		sizes.push(block.rows);
		const [numbers, texts] = block.columns.map(({ column }) => column);
		for (let row = 0; row < block.rows; row++, next++) {
			assert.equal(numbers!.get(row), next);
			assert.equal(texts!.get(row), `text ${next}`);
		}
	}
	assert.equal(next, rows);
	assert.ok(Math.max(...sizes) <= 300);
});

test("formats are found by their exact names", () => {
	assert.equal(findFormat("TSV").name, "TSV");
	assert.throws(() => findFormat("tsv"), /Unknown format tsv/);
	assert.ok(canInferSchema("JSONEachRow"));
	assert.ok(!canInferSchema("RowBinary"));
});

test("columns are inferred from the data", async () => {
	const { columns } = await inferSchema("JSONEachRow", text('{"a":1}\n{"a":2.5,"b":"x"}\n'), settingsWith());
	assert.deepEqual(
		columns.map(({ name, type }) => `${name} ${type.name}`),
		["a nullable(float64)", "b nullable(string)"],
	);
	await assert.rejects(() => inferSchema("JSONEachRow", new Uint8Array(), settingsWith()), /Cannot extract table structure/);
});

test("Native reads columns that leave out their defaults", () => {
	const revision = 54_500;
	const type = parseType("tuple(a uint64, b string)");
	const builder = type.builder();
	for (let i = 0; i < 100; i++) builder.append([i % 10 === 0 ? BigInt(i) : 0n, `row ${i}`]);
	const column = builder.finish();
	const sparsity = new ColumnSparsity(type);
	sparsity.add(column);
	sparsity.choose(0.5);
	assert.deepEqual([sparsity.sparse, ...sparsity.elements!.map((element) => element.sparse)], [false, true, false]);

	const output = new ByteWriter();
	const settings = settingsWith();
	output.varUInt(0);
	output.varUInt(1);
	output.varUInt(100);
	output.string("t");
	output.string(type.name);
	output.append(Uint8Array.of(1, 0, 1, 0));
	const serialization = sparsity.wrap(getSerialization(type), getSerialization);
	const options = { stream: () => output, format: settings, native: true, dictionaryLimit: 0 };
	const state = serialization.writePrefix(column, [], options);
	serialization.writeBulk(column, 0, 100, [], options, state);
	serialization.writeSuffix([], options, state);
	const block = new NativeReader({ revision, settings }).read(new ByteReader(output.copy()));
	assert.deepEqual(block!.columns[0]!.column.toArray(), column.toArray());
});

test("what one format writes it reads again", async () => {
	const header = headerOf({ a: "int64", b: "nullable(string)", c: "array(float64)", d: "low_cardinality(string)" });
	const builders = header.map(({ type }) => type.builder());
	const values = [
		[1n, -5n, 9007199254740993n],
		["x\t'\"\\\n", null, ""],
		[[1.5, 2], [], [-0.25]],
		["p", "", "p"],
	];
	values.forEach((list, i) => {
		for (const value of list) builders[i]!.append(value);
	});
	const { Block } = await import("../../src/common/block.ts");
	const block = new Block(header.map((column, i) => ({ ...column, column: builders[i]!.finish() })));
	const settings = settingsWith({ format_custom_escaping_rule: "JSON" });
	const names =
		"TSV TSVWithNames TSVWithNamesAndTypes CSV CSVWithNamesAndTypes TSKV Values JSON JSONCompact JSONColumns JSONCompactColumns " +
		"JSONColumnsWithMetadata JSONEachRow JSONObjectEachRow JSONCompactEachRow JSONCompactEachRowWithNamesAndTypes " +
		"JSONStringsEachRow JSONCompactStringsEachRow CustomSeparated CustomSeparatedWithNames RowBinary RowBinaryWithNamesAndTypes Native";
	for (const name of names.split(" ")) {
		const output = createOutput(name, header, settings);
		output.write(block);
		output.finish();
		const [result] = [...readBlocksSync(name, header, output.output.copy(), settings)];
		assert.deepEqual(
			result!.block.columns.map(({ column }) => column.toArray()),
			values,
			name,
		);
	}
});
