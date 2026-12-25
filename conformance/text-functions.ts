/** Compares functions of texts with a real Proton: `node conformance/text-functions.ts [group…]`. */
import { compareQueries } from "./compare.ts";

/** Texts as SQL: short, long, not ASCII, not UTF-8, with zero bytes. */
const texts = [
	"''",
	"'a'",
	"'abc'",
	"'Hello, World!'",
	"'  two  words '",
	"'привет, МИР'",
	"'ß€𝄞ab€'",
	"'a\\0b\\0'",
	"unhex('ff61fe')",
	"unhex('61e282')",
	"unhex('e28261f09d84')",
	"'aAaAbBbB aaAA the quick brown fox jumps over the lazy dog'",
];
const numbers = [
	"0",
	"1",
	"2",
	"3",
	"5",
	"100",
	"-1",
	"-2",
	"-3",
	"-100",
	"18446744073709551615",
	"9223372036854775807",
	"-9223372036854775808",
	"2.9",
	"true",
];

/** Calls with every argument as a constant, and with some as columns. */
function calls(name: string, args: readonly string[]): string[] {
	const plain = `SELECT ${name}(${args.join(", ")}) AS x`;
	const columns = `SELECT ${name}(${args.map((arg) => `materialize(${arg})`).join(", ")}) AS x FROM numbers(2)`;
	const mixed = args.map((_, i) => `SELECT ${name}(${args.map((arg, k) => (k === i ? `materialize(${arg})` : arg)).join(", ")}) AS x`);
	return args.length > 1 ? [plain, columns, ...mixed] : [plain, columns];
}

/** All ways to take one from each list. */
function choices(...lists: readonly (readonly string[])[]): string[][] {
	return lists.reduce<string[][]>((found, list) => found.flatMap((head) => list.map((item) => [...head, item])), [[]]);
}

const hexed = (queries: readonly string[]) => queries.map((sql) => sql.replace(/ AS x\b/, " AS y, hex(y) AS x"));
const kinds = [
	"to_fixed_string('abc', 4)",
	"to_low_cardinality('abc')",
	"NULL",
	"to_nullable('abc')",
	"1",
	"1.5",
	"[1, 2]",
	"['a']",
	"map_cast('a', 1)",
	"(1, 2)",
	"to_uuid('61f0c404-5cb3-11e7-907b-a6006ad3dba0')",
	"to_ipv4('1.2.3.4')",
	"to_ipv6('::1')",
	"to_date('2020-01-01')",
	"to_datetime64('2020-01-01 00:00:00', 3, 'UTC')",
	"1::decimal64(2)",
	"'abc'::dynamic",
	"true",
];

const groups: Record<string, () => string[]> = {
	one() {
		const names =
			"length length_utf8 empty not_empty ascii is_valid_utf8 visible_width lower upper lower_utf8 upper_utf8 reverse reverse_utf8 trim_left trim_right trim_both to_string_cut_to_zero to_valid_utf8 hex unhex bin unbin".split(
				" ",
			);
		return names.flatMap((name) => [
			...hexed(texts.flatMap((text) => calls(name, [text]))),
			...kinds.flatMap((kind) => calls(name, [kind])),
			`SELECT ${name}()`,
			`SELECT ${name}('a', 'b')`,
			`SELECT ${name}(to_string(number)) AS x FROM numbers(12)`,
			`SELECT ${name}(to_string(number)) AS x FROM numbers(0)`,
		]);
	},
	substring: () =>
		["substring", "substring_utf8"].flatMap((name) => [
			...hexed(choices(texts, numbers).flatMap((args) => calls(name, args))),
			...hexed(choices(texts.slice(2, 9), numbers, numbers.slice(0, 11)).flatMap((args) => calls(name, args))),
			...kinds.flatMap((kind) => [...calls(name, [kind, "1"]), ...calls(name, ["'abc'", kind]), ...calls(name, ["'abc'", "1", kind])]),
			`SELECT ${name}('a')`,
			`SELECT ${name}('a', 1, 2, 3)`,
		]),
	left: () =>
		["left", "right", "left_utf8", "right_utf8"].flatMap((name) => [
			...hexed(choices(texts, numbers).flatMap((args) => calls(name, args))),
			...kinds.flatMap((kind) => [...calls(name, [kind, "1"]), ...calls(name, ["'abc'", kind])]),
		]),
	pad: () =>
		["left_pad", "right_pad", "left_pad_utf8", "right_pad_utf8"].flatMap((name) => [
			...hexed(
				choices(texts, ["0", "1", "3", "7", "20", "40"], ["''", "'x'", "'ab'", "'€'", "unhex('e282')"]).flatMap((args) =>
					calls(name, args),
				),
			),
			...kinds.flatMap((kind) => [...calls(name, [kind, "1"]), ...calls(name, ["'abc'", kind]), ...calls(name, ["'abc'", "5", kind])]),
			...calls(name, ["'abc'", "1000001"]),
		]),
	concat: () => [
		...["concat", "concat_assume_injective"].flatMap((name) => [
			...hexed(choices(texts, texts.slice(3, 9)).flatMap((args) => calls(name, args))),
			...kinds.flatMap((kind) => [
				...calls(name, [kind]),
				...calls(name, [kind, "'x'"]),
				...calls(name, [kind, kind]),
				...calls(name, ["'x'", kind, "2"]),
			]),
			`SELECT ${name}(to_string(number), 'x', number, to_fixed_string('ab', 3)) FROM numbers(12)`,
		]),
		...kinds.flatMap((kind) => [...calls("format", ["'<{}>'", kind]), ...calls("format", ["'{1}-{0}'", kind, "'b'"])]),
		...["{", "}", "{{", "}}", "{}", "{a}", "{0", "{0}{}", "{}{0}", "{{{}}}", "{ 0}", "{1}", "{}{}", "a{0}b{0}c", "{{0}}", "{{}", "{}}"].map(
			(pattern) => `SELECT format('${pattern}', 'x')`,
		),
		...["0", "1", "2", "7", "1000001", "18446744073709551615", "-1", "1.5"].flatMap((count) =>
			calls("length(repeat", ["'ab'", `${count})`]).map((sql) => sql.replace(/\)\) AS/, ") AS").replace(/\)\)\)/g, "))")),
		),
		...kinds.flatMap((kind) => [...calls("repeat", [kind, "2"]), ...calls("repeat", ["'abc'", kind])]),
		...hexed(["65", "0", "255", "256", "-1", "1.9", "-1.9", "1e10", "nan", "3000000001.0"].flatMap((code) => calls("char", [code, "66"]))),
		...kinds.flatMap((kind) => calls("char", [kind])),
		"SELECT char()",
		...choices(["''", "'a'", "'ab'", "'a\\n'"], ["'\\n'", "'b'", "''", "'ab'"]).flatMap((args) =>
			calls("append_trailing_char_if_absent", args),
		),
		...kinds.flatMap((kind) => [
			...calls("append_trailing_char_if_absent", [kind, "'x'"]),
			...calls("append_trailing_char_if_absent", ["'x'", kind]),
		]),
	],
	ends: () =>
		["starts_with", "ends_with"].flatMap((name) => [
			...choices(
				["''", "'abc'", "'b'", "'aabc'", "to_fixed_string('abc', 4)", "to_nullable('ab')"],
				["''", "'a'", "'c'", "'bc'", "'ab'", "'c\\0'", "'abcd'", "NULL"],
			).flatMap((args) => calls(name, args)),
			...choices(
				["[]", "[1, 2]", "[1, NULL]", "['a']", "[1.5, nan]", "[[1], [2]]"],
				["[]", "[1]", "[2]", "[NULL]", "[nan]", "[[1]]", "[[2]]", "[-1]", "['a']"],
			).flatMap((args) => calls(name, args)),
			...kinds.flatMap((kind) => [...calls(name, [kind, "'a'"]), ...calls(name, ["'a'", kind])]),
		]),
	translate: () => [
		...["translate", "translate_utf8"].flatMap((name) =>
			hexed(
				choices(
					[...texts, "to_fixed_string('abc', 4)"],
					["''", "'ab'", "'abca'", "'пи'", "'€b'"],
					["''", "'xy'", "'xyzw'", "'ю€'", "'\\0𝄞'"],
				).flatMap((args) => calls(name, args)),
			),
		),
		...kinds.flatMap((kind) => calls("translate", [kind, "'a'", "'b'"])),
	],
};

const chosen = process.argv.slice(2);
for (const [name, make] of Object.entries(groups)) {
	if (chosen.length === 0 || chosen.includes(name)) await compareQueries(name, make());
}
