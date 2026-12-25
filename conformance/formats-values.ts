/** Compares values of all types as bytes and as text with a running Proton: `node conformance/formats-values.ts [type…]`. */
import type { Column } from "../src/columns/index.ts";
import { bytesToString } from "../src/common/bstr.ts";
import { ByteReader, ByteWriter } from "../src/common/bytes.ts";
import { toDbError } from "../src/common/errors.ts";
import { Settings } from "../src/common/settings.ts";
import { encodeNative, NativeReader } from "../src/formats/native.ts";
import { formatSettingsFrom } from "../src/serialization/format-settings.ts";
import { type FormatSettings, getSerialization, type TextMode } from "../src/serialization/index.ts";
import { type DataType, MapType, parseType } from "../src/types/index.ts";
import { randomLiterals } from "./random-values.ts";
import { reference } from "./reference.ts";

const plainTypes = [
	...["uint8", "uint16", "uint32", "uint64", "uint128", "uint256", "int8", "int16", "int32", "int64", "int128", "int256"],
	...["bool", "float32", "float64", "decimal(9, 0)", "decimal(9, 4)", "decimal(18, 6)", "decimal(38, 20)", "decimal(76, 1)"],
	...["string", "fixed_string(5)", "enum8('a' = 1, 'b''c' = -2, 'd\\te' = 3)", "enum16('x' = 1000)"],
	...["date", "date32", "datetime('UTC')", "datetime('America/New_York')", "datetime64(0, 'UTC')", "datetime64(3, 'Asia/Shanghai')"],
	...["datetime64(6, 'UTC')", "datetime64(9, 'UTC')", "uuid", "ipv4", "ipv6"],
];
const types = [
	...plainTypes,
	...plainTypes.filter((type) => !type.startsWith("decimal(38")).map((type) => `nullable(${type})`),
	...plainTypes.map((type) => `array(${type})`),
	"array(nullable(string))",
	"array(array(nullable(int64)))",
	"tuple(int32)",
	"tuple(int32, string)",
	"tuple(a int64, b nullable(string), `c d` array(datetime('UTC')))",
	"array(tuple(x uint8, y string))",
	"map(string, uint64)",
	"map(int32, nullable(float64))",
	"map(datetime('UTC'), array(string))",
	"low_cardinality(string)",
	"low_cardinality(nullable(string))",
	"low_cardinality(int32)",
	"array(low_cardinality(string))",
	"array(low_cardinality(nullable(fixed_string(3))))",
	"map(low_cardinality(string), low_cardinality(string))",
	"tuple(low_cardinality(string), array(tuple(low_cardinality(nullable(string)), date)))",
];

/** What stands around the only column of a row in a format. */
const textFormats: {
	format: string;
	mode: TextMode;
	before: string;
	after: string;
	between?: string;
	settings?: Record<string, string>;
}[] = [
	{ format: "TabSeparated", mode: "escaped", before: "", after: "\n" },
	{ format: "TabSeparatedRaw", mode: "raw", before: "", after: "\n" },
	{ format: "CSV", mode: "csv", before: "", after: "\n" },
	{ format: "Values", mode: "quoted", before: "(", after: ")", between: "," },
	{ format: "JSONCompactEachRow", mode: "json", before: "[", after: "]\n" },
	{
		format: "JSONCompactEachRow",
		mode: "json",
		before: "[",
		after: "]\n",
		settings: {
			output_format_json_quote_64bit_integers: "0",
			output_format_json_quote_denormals: "1",
			output_format_json_named_tuples_as_objects: "0",
			output_format_json_escape_forward_slashes: "0",
			output_format_json_quote_decimals: "1",
			output_format_json_quote_64bit_floats: "1",
			date_time_output_format: "iso",
			output_format_decimal_trailing_zeros: "1",
		},
	},
	{
		format: "CSV",
		mode: "csv",
		before: "",
		after: "\n",
		settings: { date_time_output_format: "unix_timestamp", bool_true_representation: "Yes", format_csv_null_representation: "nil" },
	},
];

let failures = 0;
let checks = 0;
const problems = new Map<string, string>();

function check(what: string, ours: string, theirs: string): boolean {
	checks++;
	if (ours === theirs) return true;
	failures++;
	if (problems.has(what)) return false;
	let at = 0;
	while (ours[at] === theirs[at]) at++;
	const show = (text: string) => JSON.stringify(text.slice(Math.max(0, at - 30), at + 60));
	problems.set(what, `at ${at}\n    here:   ${show(ours)}\n    Proton: ${show(theirs)}`);
	return false;
}

function rowsText(type: DataType, column: Column, settings: FormatSettings, form: (typeof textFormats)[number]): string {
	const output = new ByteWriter();
	const serialization = getSerialization(type);
	for (let row = 0; row < column.size; row++) {
		if (row > 0 && form.between) output.text(form.between);
		output.text(form.before);
		serialization.writeText(form.mode, column, row, output, settings);
		output.text(form.after);
	}
	return output.toString();
}

function readRows(type: DataType, text: Uint8Array, rows: number, settings: FormatSettings, form: (typeof textFormats)[number]): Column {
	const input = new ByteReader(text);
	const serialization = getSerialization(type);
	const builder = type.builder();
	for (let row = 0; row < rows; row++) {
		if (row > 0 && form.between) input.tryText(form.between);
		if (!input.tryText(form.before)) throw new Error(`No ${form.before} at ${input.position}`);
		serialization.readText(form.mode, input, builder, settings);
		if (!input.tryText(form.after)) throw new Error(`No ${form.after} at ${input.position}`);
	}
	return builder.finish();
}

async function compareType(name: string): Promise<void> {
	const quote = (text: string) => `'${text.replace(/[\\']/g, "\\$&")}'`;
	// Lists of integers and maps are not literals of the right type, but they can be read from text.
	const asText = /^array\((array|nullable\(u?int|u?int)/.test(name);
	const map = parseType(name);
	const makeMap = ({ key, value }: MapType) => {
		const size = Math.floor(Math.random() * 4);
		const list = (type: DataType) => `CAST([${randomLiterals(type.name, size).join()}], ${quote(`array(${type.name})`)})`;
		return `CAST((${list(key)}, ${list(value)}), ${quote(name)})`;
	};
	const literals =
		map instanceof MapType
			? Array.from({ length: 60 }, () => makeMap(map))
			: randomLiterals(name, 60).map((literal) => `CAST(${asText ? quote(literal) : literal}, ${quote(name)})`);
	const sql = `SELECT x FROM (SELECT array_join([${literals.join()}]) AS x) SETTINGS max_threads = 1`;
	const native = await reference(sql, "Native");
	if (native.code !== 0) {
		problems.set(`${name} not made`, native.text.slice(0, 300));
		return;
	}
	const usual = formatSettingsFrom(new Settings());
	const blocks = [];
	const input = new ByteReader(native.bytes);
	const reader = new NativeReader();
	for (let block = reader.read(input); block; block = reader.read(input)) blocks.push(block);
	check(`${name} Native`, bytesToString(encodeNative(blocks)), bytesToString(native.bytes));
	const { type, column } = blocks.find((block) => block.rows > 0)!.columns[0]!;
	const serialization = getSerialization(type);
	const values = new ByteWriter();
	for (let row = 0; row < column.size; row++) serialization.writeBinary(column, row, values, usual);
	const binary = await reference(sql, "RowBinary");
	check(`${name} RowBinary`, values.toString(), bytesToString(binary.bytes));
	const binaryInput = new ByteReader(binary.bytes);
	const builder = type.builder();
	while (!binaryInput.atEnd) serialization.readBinary(binaryInput, builder, usual);
	const again = new ByteWriter();
	const read = builder.finish();
	for (let row = 0; row < read.size; row++) serialization.writeBinary(read, row, again, usual);
	check(`${name} RowBinary read`, again.toString(), bytesToString(binary.bytes));
	for (const form of textFormats) {
		const settings = new Settings();
		for (const [setting, value] of Object.entries(form.settings ?? {})) settings.set(setting, value);
		const format = formatSettingsFrom(settings);
		const text = await reference(sql, form.format, form.settings);
		const label = `${name} ${form.format}${form.settings ? " with settings" : ""}`;
		const same = check(label, rowsText(type, column, format, form), bytesToString(text.bytes));
		// NaN and infinity are null in JSON, and raw text does not tell where values end. Floats and times with a fraction are not read as written.
		if (!same || form.settings || form.mode === "raw" || /float|datetime64/.test(name)) continue;
		try {
			check(
				`${label} read`,
				rowsText(type, readRows(type, text.bytes, column.size, format, form), format, form),
				bytesToString(text.bytes),
			);
		} catch (error) {
			check(`${label} read`, toDbError(error).message, "");
		}
	}
}

const wanted = process.argv.slice(2);
for (const name of wanted.length > 0 ? wanted : types) {
	try {
		await compareType(name);
	} catch (error) {
		failures++;
		problems.set(`${name} fails`, error instanceof Error ? error.stack!.split("\n").slice(0, 6).join("\n") : String(error));
	}
}
for (const [what, problem] of problems) console.log(`${what}: ${problem}`);
console.log(`${checks} checks, ${failures} failures`);
