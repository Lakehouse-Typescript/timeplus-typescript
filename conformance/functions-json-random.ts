/**
 * Compares the JSON functions with a running Proton for random texts, many of them broken:
 * `PROTON_URL=… node conformance/functions-json-random.ts [seed] [rounds] [--tolerant]`. Take a server of your own for this.
 * With `--tolerant` the parser is the one of `allow_simdjson = 0`.
 */
import { encodeUtf8 } from "../src/common/bstr.ts";
import { toDbError } from "../src/common/errors.ts";
import { runLocally } from "./local.ts";
import { reference } from "./reference.ts";

const args = process.argv.slice(2);
const isTolerant = args.includes("--tolerant");
const [seed = 1, rounds = 1] = args.filter((arg) => !arg.startsWith("--")).map(Number);
const settings = {
	allow_simdjson: isTolerant ? "0" : "1",
	type_json_skip_duplicated_paths: "1",
	http_write_exception_in_output_format: "0",
};
const textsPerRound = 300;

let state = seed;
function random(): number {
	state = (Math.imul(state, 1103515245) + 12345) >>> 0;
	return (state >>> 8) / 2 ** 24;
}
const below = (limit: number): number => Math.floor(random() * limit);
const pick = <T>(list: readonly T[]): T => list[below(list.length)]!;
const times = (most: number, make: () => string): string[] => Array.from({ length: below(most) }, make);
const digits = (count: number): string => Array.from({ length: count }, () => below(10)).join("");
const sign = (): string => (random() < 0.3 ? "-" : "");

const oddNumbers = (
	"0 -0 0.0 -0.0 1e5 1E+5 1e-5 9223372036854775807 9223372036854775808 -9223372036854775808 -9223372036854775809 18446744073709551615 " +
	"18446744073709551616 1e308 1.7976931348623157e308 1.7976931348623159e308 5e-324 2e-324 4.9e-324 0.1 1e400 1. .5 01 +1 - 1e 0x1 NaN Infinity"
).split(" ");
const pieces = [
	"a",
	"b",
	"é",
	"\\n",
	'\\"',
	"\\\\",
	"\\/",
	"/",
	"\\u0001",
	"\\u00e9",
	"\\u2028",
	"\\ud83d\\ude00",
	"😀",
	" ",
	"'",
	"\u2029",
	"\\u0000",
];

const makers: readonly (() => string)[] = [
	() => String(below(1000)),
	() => pick(oddNumbers),
	() => `${sign()}${1 + below(9)}${digits(below(24))}`,
	() => `${sign()}${below(100)}.${digits(1 + below(20))}`,
	() => String((random() - 0.5) * 10 ** (below(40) - 20)),
	() => `${1 + below(9)}.${digits(1 + below(18))}e${pick(["", "-", "+"])}${below(320)}`,
];
const text = (): string => `"${times(6, () => pick(pieces)).join("")}"`;
const key = (): string => pick(['"a"', '"b"', '"c"', '"a"', '"d.e"', '""', text()]);
const space = (): string => (random() < 0.1 ? pick([" ", "\n", "\t", "  "]) : "");

function value(depth: number): string {
	const kind = random();
	if (depth > 0 && kind < 0.25)
		return `{${times(4, () => `${space()}${key()}${space()}:${space()}${value(depth - 1)}`).join(`,${space()}`)}}`;
	if (depth > 0 && kind < 0.45) return `[${times(4, () => space() + value(depth - 1)).join(`${space()},`)}${space()}]`;
	if (kind < 0.75) return pick(makers)();
	return kind < 0.9 ? text() : pick(["true", "false", "null"]);
}

/** Damages some of the texts. */
function damaged(json: string): string {
	if (random() < 0.8) return json;
	const at = below(json.length);
	const [before, after] = [json.slice(0, at), json.slice(at)];
	const odd = pick(["{", "}", "[", "]", ",", ":", '"', "\\", "x", " ", "\u0001", "\u00a0"]);
	return pick([before, before + odd + after, before + after.slice(1), json + pick([" ", "x", "}", ","])]);
}

const quoted = (source: string): string => `'${source.replaceAll(/[\\']/g, "\\$&")}'`;

const types =
	"int8|uint64|int256|float32|float64|decimal(10, 3)|string|bool|date|nullable(int32)|array(int16)|array(nullable(float64))|array(string)|" +
	"map(string, string)|map(string, nullable(int64))|tuple(a int8, b string)|tuple(a nullable(float64), c array(int8))|" +
	"low_cardinality(string)|fixed_string(3)|tuple(int8, string)|array(map(string, float64))";
const objectOf = (name: string): string => `if(json_type(${name}) = 'Object', ${name}, '{}')`;

const expressions: readonly string[] = [
	...["is_valid_json", "json_type", "json_length", "json_extract_raw", "json_extract_float", "json_extract_keys", "json_array_length"],
	...["json_extract_array", "json_extract_keys_and_values_raw"],
]
	.map((name) => `${name}(x)`)
	.concat(
		...["raw", "string", "int", "uint", "float", "bool"].map((name) => [`json_extract_${name}(x, 'a')`, `json_extract_${name}(x, 1)`]),
		...["has", "extract_raw", "extract_string", "extract_int", "extract_uint", "extract_float", "extract_bool"].map(
			(name) => `simple_json_${name}(x, 'a')`,
		),
		["json_extract_raw(x, -1)", "json_type(x, 1)", "json_key(x, 1)", "json_length(x, 'a', 1)", "json_extract_array_raw(x, 'a')"],
		["json_extract_keys_and_values(x, 'string')", "json_extract_keys_and_values(x, 'nullable(float64)')"],
		["json_exists(x, '$.a')", "json_value(x, '$.a')", "json_value(x, '$[0]')", "json_values(x, '$.a', '$.b')"],
		["json_query(x, '$.a')", "json_query(x, '$[*]')", "json_query(x, '$.*')", "json_query(x, '$.a[0,1 to 2]')"],
		[`json_merge_patch(${objectOf("x")}, ${objectOf("y")})`, `${objectOf("x")}::json`],
		[`json_all_paths_with_types(${objectOf("x")}::json(max_dynamic_paths=1))`],
		...types.split("|").map((type) => [`json_extract(x, ${quoted(type)})`, `json_extract(x, 'a', ${quoted(type)})`]),
	);

async function linesHere(sql: string): Promise<string[]> {
	try {
		return new TextDecoder().decode(await runLocally(encodeUtf8(sql), "TabSeparated", settings)).split("\n");
	} catch (error) {
		return [toDbError(error).message];
	}
}

async function linesOfProton(sql: string): Promise<string[]> {
	const { text: answer, code } = await reference(sql, "TabSeparated", settings);
	return code === 0 ? answer.split("\n") : [errorText(answer)];
}

/** The text of an error without its number, name and the version. */
const errorText = (answer: string): string =>
	answer.replace(/^Code: \d+\. DB::Exception: /, "").replace(/(: while .*)?\.? \([A-Z_]+\) \(version .*\s*$/is, "");

let checks = 0;
let failures = 0;
for (let round = 0; round < rounds; round++) {
	const texts = Array.from({ length: textsPerRound }, () => damaged(value(3)));
	const pairs = texts.map((json, i) => `(${quoted(json)}, ${quoted(texts[(i + 1) % texts.length]!)})`);
	for (const expression of expressions) {
		const sql = `SELECT ${expression} FROM (SELECT array_join([${pairs.join(",")}]) AS p, p.1 AS x, p.2 AS y)`;
		checks++;
		const ours = await linesHere(sql);
		const theirs = await linesOfProton(sql);
		const different = theirs.flatMap((line, i) => (line === ours[i] ? [] : [i]));
		if (different.length === 0) continue;
		failures++;
		console.log(`${expression}: ${different.length} rows`);
		for (const i of different.slice(0, 3)) console.log(`  ${texts[i]}\n    ours   ${ours[i]}\n    theirs ${theirs[i]}`);
	}
}
console.log(`${checks} checks, ${failures} different`);
process.exit(failures > 0 ? 1 : 0);
