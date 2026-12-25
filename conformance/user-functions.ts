/**
 * Compares functions of users with a real Proton: `PROTON_URL=http://localhost:3218 node conformance/user-functions.ts [part]…`. The
 * parts are the names below. It makes functions with names that begin with `cuf_`, so take a server of your own. Texts of errors count.
 */
import { bytesToString, decodeUtf8, encodeUtf8 } from "../src/common/bstr.ts";
import { toDbError } from "../src/common/errors.ts";
import { Session } from "../src/interpreter/context.ts";
import { programPath } from "../src/storage/node-scripts.ts";
import { engineWithUsers, runInSession } from "./local.ts";
import { reference } from "./reference.ts";

type Language = "javascript" | "python";

const scalar = (language: Language, name: string, args: string, result: string, source: string): string =>
	`create or replace function ${name}(${args}) returns ${result} language ${language} as $$${source}$$`;

/** Types of arguments with values of them. */
const argumentValues: Readonly<Record<string, readonly string[]>> = {
	bool: ["true", "false"],
	int8: ["-128", "127", "0"],
	int16: ["-32768", "300"],
	int32: ["-2147483648", "2147483647"],
	int64: ["-9223372036854775808", "9223372036854775807", "9007199254740993", "-5"],
	uint8: ["0", "255"],
	uint16: ["65535"],
	uint32: ["4294967295"],
	uint64: ["18446744073709551615", "9007199254740993"],
	int128: ["1"],
	uint256: ["1"],
	float32: ["1.1", "-0.", "nan", "inf", "1e30"],
	float64: ["1.1", "-0.", "nan", "-inf", "1e300"],
	"decimal(10, 2)": ["1.5"],
	string: ["'a'", "''", "'é😀'", "'\\xff\\xfe'", "'\\0b'", "'a\\xe4\\xb8'", "'\\xed\\xa0\\x80'"],
	"fixed_string(4)": ["'ab'", "'abcd'", "'é'"],
	date: ["'1970-01-01'", "'2020-02-29'", "'2149-06-06'"],
	date32: ["'1900-01-01'", "'1969-12-31'", "'2299-12-31'"],
	datetime: ["'1970-01-01 00:00:00'", "'2020-06-01 12:34:56'"],
	"datetime('Asia/Tokyo')": ["'2020-06-01 12:34:56'"],
	"datetime64(0)": ["'2020-06-01 12:34:56'", "'1960-06-01 12:34:56'"],
	"datetime64(3)": ["'2020-06-01 12:34:56.789'", "'1960-06-01 12:34:56.789'"],
	"datetime64(6, 'America/New_York')": ["'2020-06-01 12:34:56.123456'", "'1960-06-01 12:34:56.123456'"],
	"datetime64(9)": ["'2020-06-01 12:34:56.123456789'"],
	uuid: ["'61f0c404-5cb3-11e7-907b-a6006ad3dba0'"],
	ipv4: ["'127.0.0.1'"],
	ipv6: ["'::1'"],
	"enum8('a' = 1, 'b' = -2)": ["'b'"],
	"enum16('a' = 1, 'b' = -200)": ["'b'"],
	"low_cardinality(string)": ["'a'"],
	"nullable(int32)": ["null", "5"],
	"nullable(string)": ["null", "'a'"],
	"nullable(nothing)": ["null"],
	"array(int32)": ["[]", "[1, 2, 3]"],
	"array(string)": ["['a', '']"],
	"array(nullable(string))": ["['a', null]"],
	"array(array(int64))": ["[[1], [], [2, 3]]"],
	"array(date)": ["['2020-02-29']"],
	"array(low_cardinality(string))": ["['a', 'b']"],
	"array(uuid)": ["[]", "['61f0c404-5cb3-11e7-907b-a6006ad3dba0']"],
	"tuple(int32, string)": ["(1, 'a')"],
	"tuple(a int32, b array(string))": ["(1, ['a'])"],
	"array(tuple(int32, string))": ["[(1, 'a')]"],
	"map(string, int32)": ["map('a', 1)"],
	"map(low_cardinality(string), array(uint8))": ["map('a', [1])"],
	json: ["'{\"a\": 1}'"],
	dynamic: ["1", "'a'"],
	"variant(int32, string)": ["1::int32", "'a'"],
	interval_day: ["interval 1 day"],
	"nested(a int32, b string)": ["[(1, 'a')]"],
};

const shownJavaScript = `const shown = (v) => v === null ? "null" : Array.isArray(v) ? "[" + v.map(shown).join() + "]"
	: v instanceof Date ? "Date " + v.getTime() : typeof v + " " + (Object.is(v, -0) ? "-0" : typeof v === "string" ? JSON.stringify(v) : String(v));
function cuf_shown(x) { return x.map((v) => shown(v)); }`;

/** What values of all types are inside of a function. */
const argumentsOf = (language: Language, source: string): string[] =>
	Object.entries(argumentValues).flatMap(([type, values]) => [
		scalar(language, "cuf_shown", `x ${type}`, "string", source),
		...values.map((value) => `select cuf_shown(${value}::${type})`),
		`select cuf_shown(x) from (select array_join([${values.join(", ")}])::${type} as x)`,
	]);

/** Arguments of other types than those of the function. */
const casts: readonly (readonly [type: string, value: string])[] = [
	["int8", "300"],
	["int8", "-5::int64"],
	["int32", "1.5"],
	["int32", "2::float64"],
	["int32", "'5'"],
	["int32", "'x'"],
	["int32", "null"],
	["int32", "to_nullable(5)"],
	["nullable(int32)", "5"],
	["nullable(int32)", "null"],
	["uint64", "-1"],
	["bool", "2"],
	["bool", "'yes'"],
	["string", "5"],
	["string", "[1, 2]"],
	["string", "to_low_cardinality('a')"],
	["low_cardinality(string)", "'a'"],
	["float32", "0.1"],
	["float32", "16777217"],
	["float64", "to_decimal64(1.5, 2)"],
	["date", "'2020-02-29'"],
	["date", "to_datetime('2020-02-29 12:00:00')"],
	["datetime", "to_date('2020-02-29')"],
	["datetime64(3)", "to_datetime('2020-02-29 12:00:00')"],
	["array(string)", "[1, 2]"],
	["array(int8)", "[1, 300]"],
	["array(int32)", "5"],
	["array(int32)", "[]"],
	["fixed_string(2)", "'abc'"],
	["string", "(1, 2)"],
	["string", "map('a', 1)"],
];

const castQueries = (language: Language, source: string): string[] =>
	casts.flatMap(([type, value]) => [
		scalar(language, "cuf_shown", `x ${type}`, "string", source),
		`select cuf_shown(${value})`,
		`select cuf_shown(materialize(${value})) from numbers(2)`,
	]);

const resultTypes = [
	...["bool", "int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64", "int128", "uint256", "float32", "float64"],
	...["decimal(10, 2)", "string", "fixed_string(3)", "date", "date32", "datetime", "datetime('Asia/Tokyo')", "datetime64(0)"],
	...["datetime64(3)", "datetime64(6)", "uuid", "ipv4", "ipv6", "enum8('a' = 1, 'b' = 2)", "low_cardinality(string)", "nullable(int32)"],
	...[
		"low_cardinality(nullable(string))",
		"array(low_cardinality(string))",
		"low_cardinality(int32)",
		"nullable(string)",
		"nullable(datetime64(3))",
		"array(int32)",
		"array(string)",
		"array(nullable(int32))",
		"array(array(float64))",
	],
	...["array(date)", "tuple(int32, string)", "tuple(a int32, b string)", "tuple(a array(int32), b nullable(string))"],
	...["array(tuple(a int32, b string))", "map(string, int32)", "json", "dynamic", "variant(int32, string)", "interval_day"],
	"array(tuple(a int32, b tuple(c int32)))",
];

const javascriptResults = [
	...["0", "1", "-1", "2", "255", "256", "65536", "70000.7", "-3000000000", "4294967296", "1.5", "-1.5", "1e20", "-1e20"],
	...["9007199254740993", "18446744073709551615", "9223372036854775807", "-9223372036854775808", "NaN", "Infinity", "-Infinity", "-0"],
	...["1e300", "0.1", "1e21", "true", "false", "null", "undefined", "'a'", "''", "'12'", "'é😀'", "'\\uD800x'", "'a\\0b'", "'abcdef'"],
	...["'2020-01-02'", "'2020-01-02T03:04:05.678Z'", "'foo'", "10n", "Symbol('a')", "() => 1", "{}", "{ a: 1, b: 'x' }"],
	...["{ a: [1, 2], b: null }", "{ 1: 5, 2: 'y' }", "{ a: 1, b: { c: 3 } }", "[]", "[1]", "[1.7, -1.7, 1e10]", "['a', 5]", "[null, 1]"],
	...["[[1, 2], []]", "[undefined]", "[{ a: 1, b: 'x' }]", "[{ a: 1, b: { c: 3 } }]", "[1, 'x']", "new Date(1577934245678)"],
	...["new Date(-1)", "new Date(NaN)", "[new Date(1577934245678)]", "new Map([['a', 1]])", "new Number(5)", "new String('a')"],
	...["new Uint8Array([1, 2])", "{ a: 1 }", "{ a: undefined, b: 1 }", "86400000", "1577934245678", "/a/"],
];

function javascriptResultQueries(): string[] {
	const all = `[${javascriptResults.map((value) => `() => (${value})`).join(", ")}]`;
	return resultTypes.flatMap((type) => [
		scalar("javascript", "cuf_result", "x int32", type, `const all = ${all}; function cuf_result(x) { return x.map((v) => all[v]()); }`),
		...javascriptResults.map((_, i) => `select cuf_result(${i})`),
		"select cuf_result(number::int32) from numbers(2)",
		"select to_type_name(cuf_result(1))",
	]);
}

/** Lists what the function got, with types and all digits. */
const shownPython = `
def cuf_shown(xs):
    return [repr(x) for x in xs]
`;

/** A string with half of a surrogate pair is not among them: it ends the server. */
const pythonResults = String.raw`
	0; 1; -1; 255; 256; 300; -129; 65536; 2**31; 2**32 + 5; 2**63 - 1; 2**63; -2**63; -2**63 - 1; 2**64 - 1; 2**64; 2**200; 1.5
	-0.0; 1.0; 1e300; float('nan'); float('inf'); 0.1; True; False; None; 'a'; ''; 'é😀'; 'a\0b'; 'abcdef'; b'a'; b''; b'\xff\xfe'
	b'abcdef'; bytearray(b'ab'); Text('t'); Number(7); Real(1.5); dt.date(2020, 1, 2); dt.date(1969, 12, 31); dt.date(1899, 12, 31)
	dt.date(1, 1, 1); dt.date(9999, 12, 31); dt.date(2150, 1, 1); dt.datetime(2020, 1, 2, 3, 4, 5, 678901)
	dt.datetime(1960, 1, 2, 3, 4, 5, 678901); dt.datetime(1, 1, 1); dt.datetime(9999, 1, 1)
	dt.datetime(2262, 4, 11, 23, 47, 16, 854775); dt.datetime(2262, 4, 11, 23, 47, 17)
	dt.datetime(2120, 1, 1, tzinfo=dt.timezone.utc); dt.datetime(2020, 7, 2, 3, 4, 5, 6, ZoneInfo('Europe/Berlin'))
	dt.datetime(1890, 7, 2, 3, 4, 5, 6, ZoneInfo('Europe/Berlin'))
	dt.datetime(2020, 1, 2, 3, tzinfo=dt.timezone(dt.timedelta(hours=-5, minutes=-30, seconds=-7))); dt.timedelta(1); dt.time(1, 2)
	dt.datetime(2020, 1, 2, tzinfo=NoZone()); dt.datetime(2020, 1, 2, tzinfo=BadZone()); decimal.Decimal('1.5'); decimal.Decimal(2)
	uuid.UUID(int=1); ipaddress.ip_address('1.2.3.4'); object; Bad(); Index(5); Index(2**70); Index('x'); Index(None); Index(True)
	[]; [1]; [1, 2]; [1, None]; [None]; ['a', b'b']; [1.5]; [[1.0, 2.0], []]; [[1]]; [1, 'x']; (1, 'x'); (1, 2); ('x', 1); (1,); ()
	([1, 2], None); [[1], 'x']; [(1, 'x')]; [[1, 'x']]; [(1, 'x'), (2,)]; [(1, (3,))]; [(1, 'x'), None]; {}; {'a': 1}; {1: 'a'}
	{'a': 1, b'a': 2}; {'a': None}; {b'\xff': 5}; {1, 2}; range(3); Items([1, 2]); Pair((1, 'x')); Keys({'a': 1})
	[dt.date(2020, 1, 2)]; [None, dt.datetime(2020, 1, 1)]; lambda: 1; ...; 5j; NotImplemented
`
	.trim()
	.split(/;\s+|\n\s*/);

const pythonHelp = `
import datetime as dt, decimal, ipaddress, uuid
from zoneinfo import ZoneInfo
class Text(str): pass
class Number(int): pass
class Real(float): pass
class Items(list): pass
class Pair(tuple): pass
class Keys(dict): pass
class NoZone(dt.tzinfo):
    def utcoffset(self, when): return None
class BadZone(dt.tzinfo):
    def utcoffset(self, when): raise ValueError('no zone')
class Bad:
    def __str__(self): raise ValueError('no text')
class Index:
    def __init__(self, value): self.value = value
    def __index__(self): return self.value
    def __repr__(self): return 'Index'
`;

function pythonResultQueries(): string[] {
	const all = `[${pythonResults.map((value) => `lambda: ${value}`).join(", ")}]`;
	const source = `${pythonHelp}every = ${all}\ndef cuf_result(xs):\n    return [every[x]() for x in xs]\n`;
	return resultTypes.flatMap((type) => [
		scalar("python", "cuf_result", "x int32", type, source),
		...pythonResults.map((_, i) => `select cuf_result(${i})`),
		"select cuf_result(number::int32) from numbers(2)",
	]);
}

const parts: Readonly<Record<string, () => string[]>> = {
	"javascript-arguments": () => argumentsOf("javascript", shownJavaScript),
	"javascript-casts": () => castQueries("javascript", shownJavaScript),
	"javascript-results": javascriptResultQueries,
	"python-arguments": () => argumentsOf("python", shownPython),
	"python-casts": () => castQueries("python", shownPython),
	"python-results": pythonResultQueries,
};

/** The text of an error without the notes about where it happened. */
const bareError = (text: string): string =>
	text
		.trim()
		.replaceAll(/module_[0-9a-f_]{36}/g, "module_…")
		.replaceAll(/ at 0x[0-9a-f]+/g, " at …")
		.replace(/( \(version [^)]*\)|\.?: ([Ww]hile executing|[Ww]hile processing|While converting source)[\s\S]*(?=\. \([A-Z_0-9]+\)))/g, "");

const format = "TabSeparatedWithNamesAndTypes";

const engine = engineWithUsers({ userFunctions: { python: () => programPath("python3") } });
const session = new Session(engine, "proton");
engine.access!.enter(session);

async function answerHere(sql: string): Promise<string> {
	try {
		return decodeUtf8(bytesToString(await runInSession(session, encodeUtf8(sql), format)));
	} catch (error) {
		return bareError(decodeUtf8(toDbError(error).display()));
	}
}

const wanted = process.argv.slice(2);
let failed = false;
for (const [name, queriesOf] of Object.entries(parts)) {
	if (wanted.length > 0 && !wanted.includes(name)) continue;
	let same = 0;
	const queries = queriesOf();
	let made = "";
	for (const sql of queries) {
		const { code, text } = await reference(sql, format, {});
		const theirs = code === 0 ? text : bareError(text);
		const ours = await answerHere(sql);
		if (sql.startsWith("create")) made = sql;
		if (ours === theirs) same++;
		else {
			const about = sql === made ? "" : `\n   ${made.slice(0, 120).split("\n")[0]}`;
			console.log(`== ${sql}${about}\n-- here\n${ours}\n-- Proton\n${theirs}`);
		}
	}
	failed ||= same < queries.length;
	console.log(`${name}: ${same} of ${queries.length} are the same`);
}
process.exitCode = failed ? 1 : 0;
