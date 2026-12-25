/**
 * Saves small files that a running Proton writes in binary formats, with their columns and rows as it reads them:
 * `node conformance/binary-files.ts --save=test/formats/files.jsonl [files…]`. Files of other programs can be added; their names have to
 * end with that of the format. The address of the server has to be in PROTON_URL.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { ByteReader } from "../src/common/bytes.ts";
import { AvroFileReader } from "../src/formats/avro/file.ts";
import { headerOfSchema } from "../src/formats/avro/input.ts";
import { cleaned, shortened } from "./read-locally.ts";
import { reference } from "./reference.ts";
import { masked } from "./write-locally.ts";

if (!process.env.PROTON_URL) throw new Error("PROTON_URL must be the address of a server that may crash");
const args = process.argv.slice(2);
const save = args.find((arg) => arg.startsWith("--save="))?.slice(7);
if (!save) throw new Error("--save=file is missing");

const often = (value: string): string => `if(number % 3 = 1, null, ${value})`;
const list = (value: string): string => `array_map(x -> ${value}, range(number % 4))`;
/** The columns of the files. */
const queries: Readonly<Record<string, string>> = {
	numbers: `select number % 2 = 0 as bo, to_uint8(number * 37) as u8, to_int16(number * -7919) as i16, to_uint32(number * 2654435761) as u32,
		to_int64(number * 11400714819323198485) as i64, to_float32(number / 3) as f32, if(number = 5, nan, number / 7) as f64,
		${often("number * 100")} as nu from numbers(12)`,
	decimals: `select to_decimal32(number / 4, 3) as d32, to_decimal64(-number / 4, 7) as d64, to_decimal128(number * 1e20, 4) as d128,
		${often("to_decimal64(number, 2)")} as nd from numbers(12)`,
	times: `select to_date('2020-01-01') + number * 50 as d, to_datetime('2020-01-01 00:00:00', 'UTC') + number * 5000 as t,
		to_datetime64('1990-01-01 00:00:00.123', 3, 'UTC') + number * 50000 as ms, to_datetime64('2020-01-01 00:00:00.123456', 6, 'UTC') + number as us,
		${often("to_date('2021-01-01') + number")} as nd from numbers(12)`,
	texts: `select repeat(char(97 + number % 5), number % 7) as s, to_fixed_string(to_string(number), 3) as fs, ${often("to_string(number)")} as ns,
		cast(to_string(number % 3), 'low_cardinality(string)') as lc, cast(${often("to_string(number % 2)")}, 'low_cardinality(nullable(string))') as ln
		from numbers(12)`,
	lists: `select ${list("number + x")} as a, ${list("to_string(x)")} as s, ${list("if(x = 1, null, x)")} as n,
		${list("range(x)")} as aa, map_cast('k', number, 'l', number + 1) as m, map_cast('x', [number]) as ma from numbers(9)`,
	tuples: `select cast((number, to_string(number)), 'tuple(a uint64, b string)') as t, [cast((number, [number]), 'tuple(x uint64, y array(uint64))')] as at,
		cast((${often("number")}, 'x'), 'tuple(n nullable(uint64), s string)') as nt from numbers(9)`,
	"no rows": "select number, to_string(number) as s from numbers(5) where number > 10",
	runs: "select int_div(number, 70) as a, number % 2 as b, number as c, to_string(int_div(number, 90)) as d from numbers(300)",
};
/** Values that not every format has. */
const values: Readonly<Record<string, string>> = {
	uint128: "to_uint128(5)",
	int256: "to_int256(-5)",
	decimal256: "to_decimal256(1, 30)",
	uuid: "to_uuid('61f0c404-5cb3-11e7-907b-a6006ad3dba0')",
	ipv4: "to_ipv4('1.2.3.4')",
	ipv6: "to_ipv6('fe80::1')",
	enum8: "cast('u', 'enum8(\\'u\\' = -1)')",
	date32: "to_date32('1930-01-01')",
	datetime64_4: "to_datetime64('2020-01-01 00:00:00.1234', 4, 'UTC')",
	interval: "to_interval_day(1)",
	nothing: "null",
	"empty list": "[]",
	"list of lists": "[[1], []]",
	"numbers as keys": "map_cast(1, 2)",
	json: "cast('{\"a\":1}', 'json')",
};
type Changes = Readonly<Record<string, string>>;
/** How the files are written, besides the settings that every server starts with. */
const variants: Readonly<Record<string, readonly Changes[]>> = {
	Parquet: [
		{ output_format_parquet_compression_method: "none" },
		{ output_format_parquet_compression_method: "zstd" },
		{ output_format_parquet_compression_method: "none", output_format_parquet_string_as_string: "0" },
	],
	Arrow: [{ output_format_arrow_compression_method: "none" }, { output_format_arrow_compression_method: "lz4_frame" }],
	ArrowStream: [{ output_format_arrow_compression_method: "none", output_format_arrow_low_cardinality_as_dictionary: "1" }],
	ORC: [{ output_format_orc_compression_method: "none" }, { output_format_orc_compression_method: "zlib" }],
	Avro: [{ output_format_avro_codec: "null" }, { output_format_avro_codec: "snappy" }],
};

const contents: Uint8Array[] = [];
const server = createServer((request, response) => {
	const content = contents[Number(request.url!.slice(1))] ?? new Uint8Array();
	response.setHeader("Content-Length", String(content.length));
	response.end(request.method === "HEAD" ? undefined : content);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as { port: number };

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
/** The names and types from the answer to a DESCRIBE. */
const columnsOf = (text: string): string => text.trimEnd().replace(/^([^\t\n]*\t[^\t\n]*)\t.*$/gm, "$1");
const lines: string[] = [];
const all = { ...queries, ...Object.fromEntries(Object.entries(values).map(([name, value]) => [name, `select ${value} as v`])) };
for (const [name, sql] of Object.entries(all)) {
	const { bytes, code, text } = await reference(sql, "Native");
	if (code) throw new Error(`${name}: ${text}`);
	lines.push(JSON.stringify({ name, native: base64(bytes), columns: columnsOf((await reference(`describe (${sql})`, "TSVRaw")).text) }));
}

/** The columns and the rows of a file. */
async function read(format: string, bytes: Uint8Array): Promise<{ columns?: string; rows?: string }> {
	const address = `http://127.0.0.1:${port}/${contents.push(bytes) - 1}`;
	const end =
		"settings max_threads = 1, flatten_nested = 0, input_format_arrow_skip_columns_with_unsupported_types_in_schema_inference = 1";
	if (format === "Avro") {
		// Proton does not look for the columns itself.
		const header = headerOfSchema(new AvroFileReader(new ByteReader(bytes)).schema);
		// Tables cannot have such columns.
		if (header.some(({ type }) => type.name === "nothing")) return {};
		const structure = header
			.map(({ name, type }) => `\`${name}\` ${type.name}`)
			.join(", ")
			.replace(/[\\']/g, "\\$&");
		const { text } = await reference(`select * from url('${address}', 'Avro', '${structure}') ${end}`, "TSV");
		return { columns: header.map(({ name, type }) => `${name}\t${type.name}`).join("\n"), rows: shortened(cleaned(text)) };
	}
	const { text } = await reference(`select * from url('${address}', '${format}') ${end}`, "TSV");
	const rows = shortened(cleaned(text.replaceAll(address, "?")));
	const described = await reference(`describe url('${address}', '${format}') ${end}`, "TSVRaw");
	if (described.code) return { rows };
	return { columns: columnsOf(described.text), rows };
}

for (const [format, changes] of Object.entries(variants)) {
	for (const [i, settings] of changes.entries()) {
		for (const [name, sql] of Object.entries(all)) {
			if (i > 0 && name in values) continue;
			const answer = await reference(sql, format, settings);
			const result = answer.code
				? { error: masked(answer.text.trimEnd()) }
				: { file: base64(answer.bytes), ...(await read(format, answer.bytes)) };
			lines.push(JSON.stringify({ name, format, settings, ...result }));
		}
	}
}
const formats: Readonly<Record<string, string>> = { parquet: "Parquet", orc: "ORC", arrow: "Arrow", arrows: "ArrowStream", avro: "Avro" };
for (const path of args.filter((arg) => !arg.startsWith("--"))) {
	const bytes = new Uint8Array(readFileSync(path));
	const [name, ending] = path
		.split("/")
		.at(-1)!
		.split(/\.(?=[^.]*$)/) as [string, string];
	const format = formats[ending]!;
	lines.push(JSON.stringify({ name, format, file: base64(bytes), ...(await read(format, bytes)) }));
}
server.close();
writeFileSync(save, `${lines.join("\n")}\n`);
console.log(`${lines.length} files`);
