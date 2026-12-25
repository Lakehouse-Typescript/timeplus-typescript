/**
 * Writes values of all types in a binary format here and with a running Proton, and lets both read both files:
 * `node conformance/binary-output.ts Parquet [--only=regex]`. The address of a Proton server that may crash has to be in PROTON_URL.
 * `--sql=query` takes queries of one's own instead, `--set=name=value` changes a setting; `--bytes` tells where bytes differ too, and `--dump=directory` keeps such files.
 */
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Header } from "../src/common/block.ts";
import { bytesToString, decodeUtf8, encodeUtf8, stringToBytes } from "../src/common/bstr.ts";
import { ByteReader } from "../src/common/bytes.ts";
import { AvroFileReader } from "../src/formats/avro/file.ts";
import { headerOfSchema } from "../src/formats/avro/input.ts";
import { parseColumns } from "../src/parser/index.ts";
import { makeType } from "../src/types/index.ts";
import { cleaned, readLocally } from "./read-locally.ts";
import { reference } from "./reference.ts";
import { blocksFrom, masked, writeLocally } from "./write-locally.ts";

if (!process.env.PROTON_URL) throw new Error("PROTON_URL must be the address of a server that may crash");
const args = process.argv.slice(2);
const options = args.filter((arg) => arg.startsWith("--"));
const optionsOf = (name: string): string[] =>
	options.filter((option) => option.startsWith(`--${name}=`)).map((option) => option.slice(name.length + 3));
const [format] = args.filter((arg) => !arg.startsWith("--")) as [string];
const given = Object.fromEntries(optionsOf("set").map((option) => option.split(/=(.*)/s).slice(0, 2) as [string, string]));
const only = new RegExp(optionsOf("only")[0] ?? "", "i");
const showsBytes = options.includes("--bytes");
const [dump] = optionsOf("dump");

const n = "number";
/** Expressions of a row number, by the names of their types. */
const values: Readonly<Record<string, string>> = {
	bool: `${n} % 3 = 0`,
	uint8: `to_uint8(${n} * 37)`,
	uint16: `to_uint16(${n} * 7919)`,
	uint32: `to_uint32(${n} * 2654435761)`,
	uint64: `to_uint64(${n} * 11400714819323198485)`,
	uint128: `to_uint128(${n}) * to_uint128('340282366920938463463374607431768211')`,
	uint256: `to_uint256(${n}) * to_uint256('115792089237316195423570985008687907853269984665640564039457584007913129')`,
	int8: `to_int8(${n} * 37)`,
	int16: `to_int16(${n} * 7919)`,
	int32: `to_int32(${n} * 2654435761)`,
	int64: `to_int64(${n} * 11400714819323198485)`,
	int128: `to_int128(${n}) * to_int128('-170141183460469231731687303715884105')`,
	int256: `to_int256(${n}) * to_int256('-57896044618658097711785492504343953926634992332820282019728792003956564')`,
	float32: `multi_if(${n} % 7 = 0, nan, ${n} % 7 = 1, -inf, to_float32((${n} - 50) / 3))`,
	float64: `(${n} - 50) / 3`,
	decimal32: `to_decimal32((${n} - 50) / 4, 3)`,
	decimal64: `to_decimal64((${n} - 50) / 4, 7)`,
	decimal128: `to_decimal128((${n} - 50) / 4, 20)`,
	decimal256: `to_decimal256((${n} - 50) / 4, 30)`,
	date: `to_date('2020-01-01') + ${n} * 5`,
	date32: `to_date32('1930-01-01') + ${n} * 50`,
	datetime: `to_datetime('2020-01-01 00:00:00', 'UTC') + ${n} * 5000`,
	datetime64_0: `to_datetime64('1990-01-01 00:00:00', 0, 'UTC') + ${n} * 5000`,
	datetime64_3: `to_datetime64('1960-01-01 00:00:00.123', 3, 'UTC') + ${n} * 5000`,
	datetime64_6: `to_datetime64('2020-01-01 00:00:00.123456', 6, 'Asia/Tokyo') + ${n} * 5000`,
	datetime64_9: `to_datetime64('2020-01-01 00:00:00.123456789', 9) + ${n} * 5000`,
	datetime64_4: `to_datetime64('2020-01-01 00:00:00.1234', 4, 'UTC') + ${n} * 5000`,
	string: `repeat(char(97 + ${n} % 5), ${n} % 11)`,
	odd_string: `char(${n} % 256, 200 + ${n} % 50, 0)`,
	fixed_string: `to_fixed_string(to_string(${n} % 20), 5)`,
	uuid: `to_uuid('61f0c404-5cb3-11e7-907b-a6006ad3dba0')`,
	ipv4: `to_ipv4(concat('200.2.3.', to_string(${n})))`,
	ipv6: `to_ipv6(concat('fe80::', to_string(${n})))`,
	enum8: `cast(if(${n} % 2 = 0, 'u', 'v'), 'enum8(\\'u\\' = -1, \\'v\\' = 100)')`,
	enum16: `cast(if(${n} % 2 = 0, 'u', 'v'), 'enum16(\\'u\\' = -1, \\'v\\' = 1000)')`,
	interval: `to_interval_day(${n})`,
	nothing: "null",
	empty_array: "[]",
	point: `cast((${n}, 2), 'point')`,
	dynamic: `cast(${n}, 'dynamic')`,
	variant: `cast(${n}, 'variant(string, uint64)')`,
	json: `cast('{"a":1}', 'json')`,
	object: `cast('{"a":1}', 'object(\\'json\\')')`,
	aggregate: `array_reduce('sum_state', [${n}])`,
};

/** Names of fields that a format can have. */
const fieldNames: Readonly<Record<string, string>> = { Avro: "b_c" };
const often = `${n} % 3 = 1`;
/** What values are put into. */
const shapes: Readonly<Record<string, (value: string, name: string) => string>> = {
	"": (value) => value,
	nullable: (value) => `if(${often}, null, ${value})`,
	array: (value) => `array_map(x -> ${value.replaceAll("number", "(number + x)")}, range(${n} % 4))`,
	"array of nullable": (value) => `array_map(x -> if(x % 2 = 1, null, ${value.replaceAll("number", "(number + x)")}), range(${n} % 4))`,
	"array of array": (value) =>
		`array_map(y -> array_map(x -> ${value.replaceAll("number", "(number + x + y)")}, range(y % 3)), range(${n} % 5))`,
	low: (value, name) => `cast(${value}, 'low_cardinality(${/fixed/.test(name) ? "fixed_string(5)" : name.replace(/^odd_|_\d$/g, "")})')`,
	"low nullable": (value, name) =>
		`cast(if(${often}, null, ${value}), 'low_cardinality(nullable(${/fixed/.test(name) ? "fixed_string(5)" : name.replace(/^odd_/, "")}))')`,
	"map value": (value) => `if(${n} % 3 = 0, map('a', ${value}), map('a', ${value}, 'b', ${value}))`,
	"map key": (value) => `map(${value}, ${n})`,
	tuple: (value) => `cast((${value}, ${n}), concat('tuple(a ', to_type_name(${value}), ', \`${fieldNames[format] ?? "b c"}\` uint64)'))`,
};

interface Case {
	readonly name: string;
	readonly sql: string;
	readonly settings?: Readonly<Record<string, string>>;
}

const cases: Case[] = [];
for (const [name, value] of Object.entries(values)) {
	for (const [shape, wrap] of Object.entries(shapes)) {
		if (shape.startsWith("low") && !/^(odd_|fixed_)?string$|^u?int(8|32|64|256)$|^float|^date$|^datetime$|^uuid$|^ipv4/.test(name))
			continue;
		cases.push({ name: shape ? `${shape} of ${name}` : name, sql: `select ${wrap(value, name)} as v from numbers(100)` });
	}
}
const pair = (name: string, value: string): Case => ({ name, sql: value });
cases.push(
	pair("no rows", "select number, to_string(number) as s, [number] as a from numbers(10) where number > 10"),
	pair("one row", "select 1 as a, 'x' as b, [1, 2] as c, map('a', [1]) as d, tuple(1, 'x') as e"),
	pair("constants", "select 1 as a, 'x' as b, to_nullable(3) as c from numbers(1000)"),
	pair(
		"many numbers",
		"select number as a, number % 1000 as b, int_div(number, 1000) as c, number / 7 as d, city_hash64(number) as h from numbers(300000)",
	),
	pair(
		"many texts",
		"select to_string(number) as a, to_string(number % 100) as b, repeat('abc', number % 50) as c, hex(sip_hash128(number)) as d from numbers(200000)",
	),
	pair(
		"many lists",
		"select range(number % 7) as a, array_map(x -> to_string(x), range(number % 5)) as b, [[number], [], [1, number]] as c, if(number % 10 < 8, number, null) as d from numbers(100000)",
	),
	pair(
		"rare values",
		"select if(number % 1000 = 0, to_string(number), null) as a, if(number < 50000, 0, number) as b, number % 2 = 0 as c, number > 70000 as d from numbers(100000)",
	),
	pair("names", "select 1 as `a.b`, 2 as `ä`, 3 as `a b`, 4 as `A`, 5 as `1x`, (1, 2) as t"),
	pair(
		"same names in tuples",
		"select cast((1, (2, 'x')), 'tuple(a int32, b tuple(a int32, c string))') as a, [cast((1, 'y'), 'tuple(x int8, y string)')] as n",
	),
	pair(
		"maps of maps",
		"select map('a', map(number, [number, 1])) as m, [map('x', number)] as am, map('k', (number, 'z')) as mt from numbers(20)",
	),
	pair(
		"nullable in tuples",
		"select (if(number % 2 = 0, null, number), [if(number % 3 = 0, null, 'x')], map('a', if(number % 5 = 0, null, number))) as t from numbers(50)",
	),
	pair("long text", "select repeat('x', 5000 * number) as s from numbers(5)"),
);

const contents: Uint8Array[] = [];
const server = createServer((request, response) => {
	const content = contents[Number(request.url!.slice(1))] ?? new Uint8Array();
	response.setHeader("Content-Length", String(content.length));
	response.end(request.method === "HEAD" ? undefined : content);
});
const port = Number(process.env.PORT ?? 18_100 + (process.pid % 900));
await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

/** Proton does not look into files of these formats for their structure. */
const structures: Readonly<Record<string, (bytes: Uint8Array, header: Header) => Header>> = {
	Avro: (bytes) => headerOfSchema(new AvroFileReader(new ByteReader(bytes)).schema),
	Protobuf: (_bytes, header) => header,
	ProtobufList: (_bytes, header) => header,
};
/** The marks between the blocks of a file of Avro, which are made by chance. */
function withoutMarks(bytes: Uint8Array): Uint8Array {
	if (format !== "Avro") return bytes;
	const text = bytesToString(bytes);
	return stringToBytes(text.replaceAll(text.slice(-16), "<mark>"));
}

const quote = (text: string): string => `'${text.replace(/[\\']/g, "\\$&")}'`;
const counts = { same: 0, sameBytes: 0, sameRows: 0, different: 0 };
const isSame = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]);
const cut = (text: string): string => (text.length > 700 ? `${text.slice(0, 700)}…` : text);

function report(name: string, what: string, here: string, there: string): boolean {
	if (here === there) return true;
	const ours = here.split("\n");
	const theirs = there.split("\n");
	const at = Math.max(
		0,
		ours.findIndex((line, i) => line !== theirs[i]),
	);
	console.log(
		`== ${name} | ${what} | line ${at + 1} of ${ours.length} and ${theirs.length}\n-- ours\n${cut(ours.slice(at, at + 3).join("\n"))}\n-- theirs\n${cut(theirs.slice(at, at + 3).join("\n"))}\n`,
	);
	return false;
}

/** Proton keeps the first message of a name that it has seen, until a schema is replaced. */
async function forgetSchemas(): Promise<void> {
	const { text, code } = await reference(
		"create or replace format schema conformance_reset as 'syntax = \"proto3\";' type Protobuf",
		"TSV",
	);
	if (code) throw new Error(text);
}

async function check({ name, sql, settings = {} }: Case): Promise<void> {
	const all = { ...given, ...settings };
	if (format.startsWith("Protobuf")) await forgetSchemas();
	const [theirs, native] = await Promise.all([reference(sql, format, all), reference(sql, "Native")]);
	if (native.code) {
		if (native.code === theirs.code) return;
		console.log(`== ${name} | no values: ${native.text}`);
		return;
	}
	const blocks = blocksFrom(native.bytes);
	const header: Header = blocks[0]?.header ?? (await headerOf(sql));
	const ours = writeLocally(format, { blocks: blocks.filter(({ rows }) => rows > 0), header }, all, "");
	if (theirs.code || /^(Code: |std::exception)/.test(ours)) {
		if (report(name, "error", masked(ours).slice(0, 2000), theirs.code ? masked(theirs.text.trimEnd()).replace(/\.$/, "") : "(no error)"))
			counts.same++;
		else counts.different++;
		return;
	}
	const bytes = stringToBytes(ours);
	const [own, other] = [withoutMarks(bytes), withoutMarks(theirs.bytes)];
	if (isSame(own, other)) counts.sameBytes++;
	else if (showsBytes) {
		const at = other.findIndex((byte, i) => byte !== own[i]);
		console.log(`== ${name} | bytes differ at ${at} of ${own.length} and ${other.length}`);
		if (dump) {
			writeFileSync(`${dump}/ours.bin`, own);
			writeFileSync(`${dump}/theirs.bin`, other);
		}
	}
	const addresses = [bytes, theirs.bytes].map((content) => `http://127.0.0.1:${port}/${contents.push(content) - 1}`) as [string, string];
	const end = `settings flatten_nested = 0, max_threads = 1, input_format_parquet_preserve_order = 1${Object.entries(all)
		.map(([key, value]) => `, ${key} = ${quote(value)}`)
		.join("")}`;
	const structureOf = structures[format];
	const ask = async (address: string, content: Uint8Array): Promise<[string, string]> => {
		if (structureOf) {
			const lines = structureOf(content, header).map(({ name: column, type }) => `${column}\t${type.name}`);
			const columns = lines.map((line) => `\`${line.replace("\t", "` ")}`).join(", ");
			const { text } = await reference(`select * from url('${address}', '${format}', ${quote(columns)}) ${end}`, "TSV");
			return [decodeUtf8(lines.join("\n")), cleaned(text.replaceAll(address, ""))];
		}
		const [described, rows] = await Promise.all([
			reference(`describe url('${address}', '${format}') ${end}`, "TSVRaw"),
			reference(`select * from url('${address}', '${format}') ${end}`, "TSV"),
		]);
		return [cleaned(described.text.replaceAll(address, "")), cleaned(rows.text.replaceAll(address, ""))];
	};
	const [described, rows] = await ask(addresses[0], bytes);
	const [theirDescribed, theirRows] = await ask(addresses[1], theirs.bytes);
	const inferred =
		theirDescribed !== "" && format in structures
			? theirDescribed
			: await readLocally({ format, settings: { flatten_nested: "0", ...all } }, theirs.bytes, addresses[1]);
	const structure = theirDescribed
		.split("\n")
		.map((line) => line.split("\t"))
		.map(([column, type]) => `\`${column}\` ${type}`)
		.join(", ");
	const read = theirDescribed.startsWith("Code")
		? theirRows
		: cleaned(await readLocally({ format, structure, settings: all }, theirs.bytes, addresses[1]));
	const isFine = [
		report(name, "their structure of our file", described, theirDescribed),
		report(name, "their rows of our file", rows, theirRows),
		report(
			name,
			"our structure of their file",
			cleaned(inferred).replaceAll(addresses[1], ""),
			theirDescribed.replace(/^([^\t\n]*\t[^\t\n]*)\t.*$/gm, "$1"),
		),
		report(name, "our rows of their file", read.replaceAll(addresses[1], ""), theirRows),
	].every(Boolean);
	if (isFine) counts.sameRows++;
	else counts.different++;
}

async function headerOf(sql: string): Promise<Header> {
	const { text } = await reference(`describe (${sql})`, "TSVRaw");
	const structure = text
		.trimEnd()
		.split("\n")
		.map((line) => `\`${line.replace("\t", "` ").split("\t")[0]}`);
	return parseColumns(encodeUtf8(structure.join(", "))).map(({ name, type }) => ({ name, type: makeType(type!) }));
}

const own = optionsOf("sql").map((sql) => pair(sql, sql));
const chosen = own.length > 0 ? own : cases.filter(({ name }) => only.test(name));
const [part, parts] = (optionsOf("part")[0] ?? "0/1").split("/").map(Number) as [number, number];
for (const [i, one] of chosen.entries()) {
	if (i % parts !== part) continue;
	try {
		await check(one);
	} catch (error) {
		counts.different++;
		console.log(`== ${one.name} | ${(error as Error).stack}`);
		if ((error as Error).message === "fetch failed") break;
	}
}
server.close();
console.log(`${counts.sameRows} same rows (${counts.sameBytes} same bytes), ${counts.same} same errors, ${counts.different} different`);
process.exit(counts.different === 0 ? 0 : 1);
