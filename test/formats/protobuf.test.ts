import assert from "node:assert/strict";
import { test } from "node:test";
import { Settings } from "../../src/common/settings.ts";
import { createOutput, formatSettingsFrom, inferSchema, readBlocks } from "../../src/formats/index.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { newFormatServices } from "../../src/storage/format-services.ts";
import { parseType } from "../../src/types/index.ts";
import { TestClient } from "../system/support.ts";

type Changes = Readonly<Record<string, string>>;

/** Settings for a file `s` with a schema, whose message is `M`. */
function settingsFor(schema: string, changes: Changes = {}) {
	const settings = new Settings();
	for (const [name, value] of Object.entries({ format_schema: "s:M", ...changes })) settings.set(name, value);
	settings.services = {
		...newFormatServices({ schemaFiles: new MemoryFiles(), web: { fetch }, host: undefined }),
		readSchema: (path) => (path === "s.proto" ? schema : undefined),
	};
	return formatSettingsFrom(settings);
}

const headerOf = (columns: Changes) => Object.entries(columns).map(([name, type]) => ({ name, type: parseType(type) }));
const proto3 = (text: string): string => `syntax = "proto3";\n${text}`;

async function read(
	format: string,
	schema: string,
	columns: Changes,
	hex: string,
	pieces = 0,
	changes: Changes = {},
): Promise<unknown[][]> {
	const header = headerOf(columns);
	const bytes = Uint8Array.from(Buffer.from(hex.replaceAll(" ", ""), "hex"));
	const source =
		pieces > 0 ? Array.from({ length: Math.ceil(bytes.length / pieces) }, (_, i) => bytes.slice(i * pieces, (i + 1) * pieces)) : bytes;
	const rows: unknown[][] = [];
	for await (const { block } of readBlocks(format, header, source, settingsFor(schema, changes))) {
		for (let row = 0; row < block.rows; row++) rows.push(block.columns.map(({ column }) => column.toArray()[row]));
	}
	return rows;
}

function write(format: string, schema: string, columns: Changes, rows: readonly (readonly unknown[])[], changes: Changes = {}): string {
	const header = headerOf(columns);
	const output = createOutput(format, header, settingsFor(schema, changes));
	const filled = header.map(({ name, type }, i) => ({ name, type, column: type.columnOf(rows.map((row) => row[i]) as never) }));
	if (rows.length > 0) output.write({ columns: filled, rows: rows.length } as never);
	output.finish();
	return Buffer.from(output.take()).toString("hex");
}

const mixed = proto3(`message M {
	int32 i = 1; sint64 z = 2; fixed32 f = 3; double d = 4; bool b = 5; string s = 6; E e = 7; Sub m = 8; repeated int32 r = 9;
	map<string, int32> k = 10; repeated Sub l = 11;
	message Sub { int32 x = 1; int32 y = 2; }
}
enum E { ea = 0; eb = 1; ec = 300; }`);

test("columns of a schema", async () => {
	const columnsOf = async (schema: string, format = "Protobuf"): Promise<string> => {
		const { columns } = await inferSchema(format, new Uint8Array(0), settingsFor(schema));
		return columns.map(({ name, type }) => `${name} ${type.name}`).join(", ");
	};
	assert.equal(
		await columnsOf(mixed),
		"i int32, z int64, f uint32, d float64, b uint8, s string, e enum16('ea' = 0, 'eb' = 1, 'ec' = 300), m tuple(x int32, y int32), r array(int32), " +
			"k map(string, int32), l array(tuple(x int32, y int32))",
	);
	assert.equal(await columnsOf(proto3("message M { N a = 1; } message N { repeated bytes b = 1; }")), "a_b array(string)");
	assert.equal(await columnsOf(proto3("message Envelope { message M { int32 a = 1; } }"), "ProtobufList"), "a int32");
	await assert.rejects(
		columnsOf(proto3("message M { M a = 1; int32 b = 2; }")),
		/The message 'M' contains itself, so that there is no type for it/,
	);
});

test("mistakes in schemas have their places", async () => {
	const failure = async (schema: string): Promise<string> => {
		try {
			await read("ProtobufSingle", schema, { a: "int32" }, "0805");
			return "";
		} catch (error) {
			return (error as Error).message;
		}
	};
	const place = (line: number, column: number, text: string): string =>
		`Cannot parse 's.proto' file, found an error at line ${line}, column ${column}, ${text}`;
	assert.equal(await failure(proto3("message M { int32 a = 1 }")), place(1, 24, 'Expected ";".'));
	assert.equal(await failure(proto3("message M { Nix a = 1; }")), place(1, 12, '"Nix" is not defined.'));
	assert.equal(
		await failure(proto3("message M { int32 a = 1; int32 b = 1; }")),
		place(1, 35, 'Field number 1 has already been used in "M" by field "a".'),
	);
	assert.equal(await failure(proto3("message N { int32 a = 1; }")), "Could not find a message named 'M' in the schema file 's.proto'");
});

test("messages into columns", async () => {
	const all =
		"08feffffffffffffffff01 1003 1d05000000 21000000000000f83f 2801 3202c3a4 3801 42040801 1002 4a03010203 5205 0a01611007 5a020801 5a00";
	const columns = {
		i: "int16",
		z: "string",
		f: "decimal(9, 2)",
		d: "float32",
		b: "bool",
		s: "low_cardinality(string)",
		e: "string",
		"m.x": "int8",
		"m.y": "nullable(int64)",
		r: "array(uint8)",
		k: "map(string, int32)",
		"l.x": "array(int32)",
		"l.q": "array(string)",
		none: "string",
	};
	const [row] = await read("ProtobufSingle", mixed, columns, all);
	assert.deepEqual(row, [-2, "-2", 500, 1.5, 1, "\xc3\xa4", "eb", 1, 2n, [1, 2, 3], [["a", 7]], [1, 0], ["", ""], ""]);
	assert.deepEqual(await read("ProtobufSingle", mixed, { i: "int32", e: "enum8('EB' = 5, 'EA' = 1)" }, "0805 0806 9a060101"), [[6, 1]]);
	assert.deepEqual(await read("ProtobufSingle", mixed, { m: "tuple(y uint8, x string)" }, "42020801 42021002"), [[[2, "1"]]]);
});

test("rows with their lengths, in pieces of any size", async () => {
	const hex = "02 0801 00 05 0802 320178";
	for (const pieces of [0, 1, 3]) {
		assert.deepEqual(await read("Protobuf", mixed, { i: "int32", s: "string" }, hex, pieces), [
			[1, ""],
			[0, ""],
			[2, "x"],
		]);
	}
	const list = proto3("message Envelope { message M { int32 a = 1; } repeated M m = 1; }");
	for (const pieces of [0, 1]) assert.deepEqual(await read("ProtobufList", list, { a: "int32" }, "06 0a020801 0a00", pieces), [[1], [0]]);
	await assert.rejects(
		read("Protobuf", mixed, { i: "int32" }, "02 0801 01 0801"),
		/Protobuf messages are corrupted or don't match the provided schema\. Please note that Protobuf stream is length-delimited/,
	);
});

test("fields of proto2 have defaults, and groups are messages", async () => {
	const schema = `syntax = "proto2"; message M { required int32 r = 1; optional int32 o = 2 [default = -7]; optional string s = 3 [default = "ab\\n"];
		optional group G = 4 { optional int32 a = 1; repeated group H = 2 { optional int32 b = 1; } } optional E e = 5 [default = y]; enum E { x = 1; y = 2; } }`;
	const columns = { r: "int32", o: "int64", s: "fixed_string(4)", e: "string" };
	assert.deepEqual(await read("ProtobufSingle", schema, columns, "0801"), [[1, -7n, "ab\n\0", "y"]]);
	assert.deepEqual(await read("ProtobufSingle", schema, { "g.a": "int32", "g.h.b": "array(int32)" }, "23 0805 13 0801 14 13 14 24"), [
		[5, [1, 0]],
	]);
	// Proton itself fails when it has to leave out a group that is not empty.
	assert.deepEqual(await read("ProtobufSingle", schema, { r: "int32" }, "23 0805 13 0801 14 13 14 24 0807"), [[7]]);
	assert.throws(() => write("ProtobufSingle", schema, { o: "int32" }, [[1]]), /Field 'M\.r' is required to be set/);
});

test("columns into messages", () => {
	const columns = {
		i: "int8",
		z: "int64",
		f: "ipv4",
		d: "decimal(9, 1)",
		s: "nullable(string)",
		e: "enum8('eb' = 5)",
		"m.x": "int32",
		r: "array(low_cardinality(string))",
		k: "map(string, uint8)",
		"l.x": "array(int32)",
		"l.y": "array(int32)",
	};
	const row = [-1, -2n, 16909060, 15, null, 5, 0, ["1", "20"], [["a", 0]], [0, 1], [2, 0]];
	assert.equal(
		write("ProtobufSingle", mixed, columns, [row]),
		"08ffffffffffffffffff01 1003 1d04030201 21000000000000f83f 3801 4a020114 52050a01611000 5a021002 5a020801".replaceAll(" ", ""),
	);
	assert.equal(write("Protobuf", mixed, { i: "int32" }, [[1], [0]]), "02080100");
	assert.throws(() => write("ProtobufSingle", mixed, { i: "int32" }, [[1], [0]]), /can't be used to write multiple rows/);
	assert.throws(
		() => write("Protobuf", mixed, { b: "string" }, [["x"]]),
		/Could not convert value 'x' from type string to type bool while writing/,
	);
	const list = proto3("message Envelope { message M { int32 a = 1; } repeated M m = 1; }");
	assert.equal(write("ProtobufList", list, { a: "int32" }, [[1], [0]]), "060a0208010a00");
	assert.equal(write("ProtobufList", list, { a: "int32" }, []), "00");
});

test("a value may stand in a message of its own", async () => {
	const schema = proto3(
		'import "google/protobuf/wrappers.proto"; message M { google.protobuf.StringValue s = 1; google.protobuf.Int32Value i = 2; }',
	);
	const columns = { s: "nullable(string)", i: "nullable(int32)" };
	const flat = { input_format_protobuf_flatten_google_wrappers: "1", output_format_protobuf_nullables_with_google_wrappers: "1" };
	assert.deepEqual(await read("ProtobufSingle", schema, columns, "0a00", 0, flat), [["", null]]);
	assert.equal(write("ProtobufSingle", schema, columns, [["", null]], flat), "0a00");
});

test("a schema can be made for the columns", () => {
	const changes = { format_schema: "", format_protobuf_use_autogenerated_schema: "1" };
	assert.equal(write("Protobuf", "", { a: "uint8", "b.c": "string" }, [[5, "x"]], changes), "07080512030a0178");
});

test("schemas from statements", async () => {
	const client = new TestClient();
	const create = (text: string): string => `CREATE OR REPLACE FORMAT SCHEMA p AS '${text}' TYPE Protobuf`;
	assert.equal(await client.run(create('syntax = "proto3"; message P { int32 a = 1; string b = 2; }')), "");
	const settings = "SETTINGS format_schema = 'p:P'";
	const rows = "FROM (SELECT number AS a, to_string(number) AS b FROM numbers(1, 2))";
	assert.equal(await client.run(`SELECT hex(format_row('Protobuf', a, b)) ${rows} ${settings}`), "050801120131\n050802120132");
	assert.match(
		await client.run(`SELECT format_row('ProtobufSingle', a, b) ${rows} ${settings}`),
		/^Code: 546\..*can't be used to write multiple rows/,
	);
	await client.run(create('syntax = "proto3"; message P { string b = 1; }'));
	assert.equal(await client.run(`SELECT hex(format_row_no_newline('Protobuf', b)) FROM (SELECT 'x' AS b) ${settings}`), "030A01");
	assert.match(await client.run(create("message P {")), /^Code: 2614\. .*Reached end of input in message definition/);
	await client.engine.stop();
});
