/**
 * Compares codecs of columns with a running Proton: what `CODEC(…)` becomes or how it fails for each type, and the files of columns. Our
 * decompressor must read each file, and codecs whose output does not depend on an implementation must give the same bytes.
 */
import { readFileSync } from "node:fs";
import { blockSize, checkCodec, codecOf, compressBlock, decompressBlock } from "../src/common/compression/index.ts";
import { DbError } from "../src/common/errors.ts";
import { formatNode, parseExpression } from "../src/parser/index.ts";
import { parseType } from "../src/types/index.ts";
import { reference } from "./reference.ts";

const DATABASE = "compression_conformance";
let checks = 0;
let failures = 0;

function compare(what: string, ours: string, theirs: string): void {
	checks++;
	if (ours === theirs) return;
	if (failures++ < 30) console.log(`${what}\n  ours:   ${ours.slice(0, 300)}\n  proton: ${theirs.slice(0, 300)}`);
}

async function run(sql: string, settings: Record<string, string> = {}): Promise<string> {
	const { text, code } = await reference(sql, "TSVRaw", settings);
	return code === 0 ? text.trimEnd() : text.trimEnd().replace(/ \(version .*$/s, "");
}

const codecs = [
	"LZ4;lz4;LZ4HC;LZ4HC(3);ZSTD;ZSTD(3);ZSTD(30);ZSTD(3, 24);ZSTD(3, 5);ZSTD(3, 0);ZSTD('a');ZSTD(-1);ZSTD(1,2,3);NONE;NONE, LZ4;Delta;Delta, LZ4",
	"Delta(3), LZ4;Delta(4), ZSTD(3);Delta('a'), LZ4;Delta(1,2), LZ4;DoubleDelta;DoubleDelta(2);DoubleDelta();Gorilla;Gorilla, LZ4;T64;T64('bit')",
	"T64('byte');T64('x');T64(1);T64(x);T64('bit', 2);T64, LZ4;Default;Delta, Default;Default(1);Multiple;Foo;LZ4, Delta;LZ4, LZ4;AES_128_GCM_SIV",
	"LZ4(1);NONE(1);LZ4();Delta(), LZ4;Delta(4);LZ4, AES_128_GCM_SIV;AES_256_GCM_SIV, LZ4;AES_128_GCM_SIV(1);T64, T64, ZSTD;Delta(x), LZ4",
	"ZSTD(1+1);GCD;FPC;Delta(-1), LZ4;Delta(8.0), LZ4;LZ4HC(1,2);LZ4HC('a');LZ4HC(x);ZSTD(1, x);ZSTD(1, 'a');Delta(null), LZ4;Delta(1::uint8), LZ4",
].flatMap((line) => line.split(";"));
const types = [
	"uint32;string;float64;tuple(uint32, uint64);tuple(uint32, float32);array(uint16);nullable(datetime64(3));low_cardinality(string);uint128;uuid",
	"map(string, uint8);map(uint8, uint16);fixed_string(4);fixed_string(3);decimal(9,2);decimal(30,2);enum8('a'=1);variant(uint8, string)",
	"variant(uint8, uint16);dynamic;ipv4;ipv6;bool;date;date32;array(array(uint64));low_cardinality(nullable(string));low_cardinality(uint8)",
	"int256;tuple(a uint8, b tuple(c uint8, d array(uint8)))",
].flatMap((line) => line.split(";"));

function oursOf(type: string, codec: string, suspicious: boolean): string {
	try {
		return formatNode(checkCodec(parseExpression(`CODEC(${codec})`), parseType(type), { allowSuspicious: suspicious }));
	} catch (error) {
		return error instanceof DbError ? error.display() : String(error);
	}
}

async function compareDescriptions(): Promise<void> {
	const pairs = [
		...codecs.map((codec) => ["uint32", codec]),
		...types.flatMap((type) => ["Delta, LZ4", "DoubleDelta", "Gorilla", "T64", "LZ4"].map((codec) => [type, codec])),
	];
	for (const suspicious of [false, true]) {
		const settings = {
			allow_suspicious_codecs: suspicious ? "1" : "0",
			allow_suspicious_variant_types: "1",
			allow_suspicious_low_cardinality_types: "1",
		};
		for (const [type, codec] of pairs as [string, string][]) {
			const table = `${DATABASE}.descriptions`;
			const created = await run(`create stream ${table} (k uint8, c ${type} CODEC(${codec})) engine=MergeTree order by k`, settings);
			let theirs = created;
			if (created === "") {
				theirs = await run(
					`select compression_codec from system.columns where database = '${DATABASE}' and table = 'descriptions' and name = 'c'`,
				);
				await run(`drop stream ${table}`);
			}
			compare(`${type} ${codec}`, oursOf(type, codec, suspicious), theirs);
		}
	}
}

/** Expressions over `number` that give values of any whole type after a cast. */
const patterns: Record<string, string> = {
	steps: "number * 3 + 17",
	squares: "number * number",
	same: "42",
	random: "cityHash64(number)",
	small: "cityHash64(number) % 5",
	"both signs": "to_int64(cityHash64(number) % 1000) - 500",
	negative: "-to_int64(cityHash64(number) % 100) - 1",
	jumps: "if(number % 100 = 7, cityHash64(number), number * 1000)",
	limits: "multi_if(number % 3 = 0, to_int64(9223372036854775807), number % 3 = 1, to_int64(-1), to_int64(0))",
};
const casts: Record<string, string> = Object.fromEntries([
	...["uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64", "float32", "float64", "datetime"].map((type) => [
		type,
		`to_${type}($)`,
	]),
	["bool", "($) % 2 = 1"],
	["date", "to_date(to_uint16($))"],
	["date32", "to_date32(to_uint16($))"],
	["datetime64(3)", "from_unix_timestamp64_milli(to_int64($) % 1000000000000)"],
	["decimal(9, 2)", "to_decimal32(to_int32($) % 1000000, 2)"],
	["decimal(18, 4)", "to_decimal64(to_int64($) % 10000000000, 4)"],
	["enum8('a' = -5, 'b' = 0, 'c' = 100)", "CAST(['a', 'b', 'c'][to_uint8($) % 3 + 1], 'enum8(\\'a\\' = -5, \\'b\\' = 0, \\'c\\' = 100)')"],
	[
		"enum16('a' = -500, 'b' = 0, 'c' = 1000)",
		"CAST(['a', 'b', 'c'][to_uint8($) % 3 + 1], 'enum16(\\'a\\' = -500, \\'b\\' = 0, \\'c\\' = 1000)')",
	],
	["ipv4", "ipv4_num_to_string(to_uint32($))"],
	["fixed_string(4)", "to_fixed_string(substring(hex(cityHash64($)), 1, 4), 4)"],
]);
/** `DoubleDelta` and `Gorilla` are not put behind others here: Proton then loses the last bytes of blocks that are no multiple of the value size. */
const deterministic = ["NONE", "Delta", "DoubleDelta", "Gorilla", "T64", "T64('bit')", "Delta, NONE", "DoubleDelta, NONE"];
const others = ["LZ4", "LZ4HC", "ZSTD", "ZSTD(5)", "ZSTD(3, 20)", "Delta, LZ4", "DoubleDelta, ZSTD"];

function compareFile(what: string, file: Uint8Array, data: Uint8Array, codecText: string, type: string, sameBytes: boolean): void {
	const parsed = checkCodec(parseExpression(`CODEC(${codecText})`), parseType(type), { allowSuspicious: true });
	const codec = codecOf(parsed, { type: parseType(type) });
	let at = 0;
	let done = 0;
	while (at < file.length) {
		const size = blockSize(file, at)!;
		const block = file.subarray(at, at + size);
		const plain = decompressBlock(file, at);
		const expected = Buffer.from(data.subarray(done, done + plain.length));
		compare(`${what}: decompressed`, String(expected.equals(plain)), "true");
		const packed = compressBlock(codec, plain);
		if (sameBytes) compare(`${what}: compressed`, Buffer.from(packed).toString("hex"), Buffer.from(block).toString("hex"));
		else compare(`${what}: there and back`, String(expected.equals(decompressBlock(packed))), "true");
		at += size;
		done += plain.length;
	}
	compare(`${what}: size`, String(done), String(data.length));
}

async function compareFiles(): Promise<void> {
	const settings = { allow_suspicious_codecs: "1" };
	for (const [pattern, expression] of Object.entries(patterns)) {
		const columns: { type: string; codec: string; value: string }[] = [];
		for (const [type, cast] of Object.entries(casts)) {
			for (const codec of [...deterministic, ...others]) {
				if (codec.startsWith("T64") && /^(float|ipv4|date32|fixed)/.test(type)) continue;
				columns.push({ type, codec, value: cast.replaceAll("$", expression) });
			}
		}
		for (const rows of [1, 2, 63, 64, 65, 1000, 20000]) {
			const table = `${DATABASE}.files`;
			const definitions = columns.map(({ type, codec }, i) => `c${i} ${type} CODEC(${codec})`).join(", ");
			for (const sql of [
				`create stream ${table} (k uint32, ${definitions}) engine=MergeTree order by k settings min_bytes_for_wide_part = 0, ratio_of_defaults_for_sparse_serialization = 1`,
				`insert into ${table} select number, ${columns.map(({ value }) => value).join(", ")} from numbers(${rows})`,
			]) {
				const answer = await run(sql, settings);
				if (answer !== "") throw new Error(`${pattern}: ${answer}`);
			}
			const path = await run(`select path from system.parts where database = '${DATABASE}' and table = 'files' and active`);
			let data: Uint8Array = new Uint8Array(0);
			for (const [i, { type, codec }] of columns.entries()) {
				if (type !== columns[i - 1]?.type) data = (await reference(`select c${i} from ${table} order by k`, "RowBinary")).bytes;
				const what = `${pattern}, ${rows} rows of ${type} CODEC(${codec})`;
				compareFile(what, readFileSync(`${path}c${i}.bin`), data, codec, type, deterministic.includes(codec));
			}
			await run(`drop stream ${table}`);
		}
	}
}

await run(`create database if not exists ${DATABASE}`);
try {
	await compareDescriptions();
	await compareFiles();
} finally {
	await run(`drop database if exists ${DATABASE} cascade`);
	await run(`drop database if exists ${DATABASE}`);
}
console.log(`${checks} checks, ${failures} differences`);
process.exitCode = failures === 0 ? 0 : 1;
