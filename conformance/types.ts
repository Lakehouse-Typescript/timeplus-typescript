/**
 * Compares the names of types, the errors of wrong ones and the subcolumns with a running Proton: `node conformance/types.ts`.
 * It makes streams, so PROTON_URL has to be the address of a server that nobody else uses. With `--save=file`, the answers are written for the unit tests.
 */
import "../src/aggregates/index.ts";
import { writeFileSync } from "node:fs";
import { reference } from "./reference.ts";
import { subcolumnsHere, typeNameHere } from "./types-locally.ts";

if (!process.env.PROTON_URL) throw new Error("PROTON_URL must be the address of a server of your own");

const names = [
	...[
		"uint8",
		"UInt8",
		"int",
		"integer",
		"tinyint",
		"smallint",
		"bigint",
		"float",
		"double",
		"real",
		"text",
		"varchar",
		"varchar(10)",
		"blob",
	],
	...["bool", "boolean", "byte", "char", "timestamp", "uuid", "UUID", "ipv4", "INET4", "inet6", "string", "String", "string(5)"],
	...["int unsigned", "tinyint signed", "int(11) unsigned", "double precision", "character varying(3)", "national character", "binary(3)"],
	...["foo", "foo(1)", "", "uint8 uint8", "uint8)", "uint8(3)", "uint8()", "string()"],
	...[
		"fixed_string(3)",
		"fixed_string",
		"fixed_string(0)",
		"fixed_string(-1)",
		"fixed_string('a')",
		"fixed_string(1, 2)",
		"fixed_string(16777217)",
	],
	...[
		"decimal",
		"decimal(9)",
		"decimal(9, 2)",
		"decimal(77, 2)",
		"decimal(0, 0)",
		"decimal(9, 10)",
		"decimal(9, -1)",
		"decimal('a')",
		"decimal(1,2,3)",
	],
	...[
		"decimal32(3)",
		"decimal32(10)",
		"decimal64(3)",
		"decimal128(3)",
		"decimal256(76)",
		"decimal256(77)",
		"decimal32",
		"dec(9,2)",
		"numeric(5)",
	],
	...["date", "date32", "date(1)", "datetime", "datetime('UTC')", "datetime('Nowhere')", "datetime(1)", "datetime('UTC', 1)", "DATETIME"],
	...["datetime64", "datetime64(3)", "datetime64(3, 'UTC')", "datetime64(10)", "datetime64(-1)", "datetime64('UTC')", "datetime64(3, 'X')"],
	...[
		"datetime64(3, 'UTC', 1)",
		"enum('a', 'b')",
		"enum('a' = 1, 'b')",
		"enum8('a' = 1)",
		"enum8('a' = 128)",
		"enum8('a' = -128)",
		"enum8",
	],
	...["enum8()", "enum8('a' = 1, 'a' = 2)", "enum8('a' = 1, 'b' = 1)", "enum16('a' = 32768)", "enum16('a' = 1000, 'b' = -5)", "enum(1)"],
	...["enum('a' = 200)", "enum8('b' = 2, 'a' = 1)", "enum8('it''s' = 1, 'tab\\t' = 2, 'back\\\\' = 3)", "enum8('a' = 'b')", "enum8(a = 1)"],
	...[
		"array(int8)",
		"array",
		"array()",
		"array(int8, int8)",
		"array(1)",
		"array(nullable(string))",
		"Array(Int8)",
		"array(array(array(int8)))",
	],
	...["nullable(int8)", "nullable", "nullable(nullable(int8))", "nullable(array(int8))", "nullable(tuple(int8))", "nullable(int8, int8)"],
	...["nullable(nothing)", "nullable(low_cardinality(string))", "nullable(map(string, int8))", "nullable(dynamic)", "nullable(json)"],
	...[
		"tuple(int8)",
		"tuple()",
		"tuple",
		"tuple(a int8, b string)",
		"tuple(a int8, string)",
		"tuple(a int8, a string)",
		"tuple(`a b` int8, `c.d` int8)",
	],
	...[
		"tuple(`a``b` int8)",
		"tuple(1)",
		"tuple(a tuple(b int8), c array(tuple(d int8)))",
		"tuple(`` int8)",
		"tuple(`1` int8)",
		"tuple(`select` int8)",
	],
	...["map(string, int8)", "map(string)", "map()", "map(string, int8, int8)", "map(float64, int8)", "map(nullable(string), int8)"],
	...[
		"map(low_cardinality(string), int8)",
		"map(low_cardinality(nullable(string)), int8)",
		"map(array(int8), int8)",
		"map(tuple(int8), int8)",
	],
	...["map(uuid, map(int8, string))", "map(decimal(9, 2), int8)", "map(enum8('a' = 1), int8)", "map(json, int8)", "map(dynamic, int8)"],
	...[
		"low_cardinality(string)",
		"low_cardinality(nullable(string))",
		"low_cardinality(int8)",
		"low_cardinality(array(int8))",
		"low_cardinality",
	],
	...["low_cardinality(date)", "low_cardinality(datetime)", "low_cardinality(uuid)", "low_cardinality(ipv4)", "low_cardinality(bool)"],
	...["low_cardinality(int128)", "low_cardinality(decimal(9, 2))", "low_cardinality(enum8('a' = 1))", "low_cardinality(fixed_string(3))"],
	...["low_cardinality(low_cardinality(string))", "low_cardinality(datetime64(3))", "low_cardinality(json)", "low_cardinality(date32)"],
	...["variant(int8, string)", "variant(string, int8)", "variant(int8, int8)", "variant()", "variant", "variant(nullable(int8), string)"],
	...[
		"variant(variant(int8, string), bool)",
		"variant(dynamic, int8)",
		"variant(array(int8), map(string, int8), tuple(a int8))",
		"variant(nothing, int8)",
	],
	...["variant(low_cardinality(nullable(string)), int8)", "variant(low_cardinality(string), string)", "variant(json, int8)"],
	...[
		"dynamic",
		"dynamic(max_types=3)",
		"dynamic(max_types=255)",
		"dynamic(max_types=0)",
		"dynamic(3)",
		"dynamic(max_types='a')",
		"dynamic(foo=1)",
	],
	...["dynamic()", "dynamic(max_types=3, max_types=4)", "dynamic(max_types=-1)"],
	...["json", "json()", "json(max_dynamic_paths=3)", "json(max_dynamic_paths=1024, max_dynamic_types=32)", "json(max_dynamic_types=300)"],
	...[
		"json(max_dynamic_paths=20000)",
		"json(a int8)",
		"json(b int8, a string)",
		"json(a.b int8, a.b string)",
		"json(a.b int8, a.c int8, SKIP d)",
	],
	...[
		"json(SKIP a, SKIP b.c)",
		"json(SKIP a, SKIP a)",
		"json(SKIP REGEXP 'a.*')",
		"json(SKIP REGEXP '(')",
		"json(a int8, SKIP a)",
		"json(foo=1)",
	],
	...[
		"json(`a b`.`c-d` int8)",
		"json(a json(b int8))",
		"json(a array(json))",
		"json(max_dynamic_paths='a')",
		"json(skip a)",
		"json(a)",
		"Object('json')",
	],
	...["interval_second", "interval_day", "interval_nanosecond", "IntervalDay", "interval second", "interval_quarter"],
	...[
		"aggregate_function(sum, int32)",
		"aggregate_function(count)",
		"aggregate_function(quantile(0.5), float64)",
		"aggregate_function(foo, int8)",
	],
	...[
		"aggregate_function(sum, string)",
		"aggregate_function()",
		"aggregate_function(1, avg, uint8)",
		"aggregate_function(top_k(3), string)",
	],
	...[
		"simple_aggregate_function(sum, uint64)",
		"simple_aggregate_function(avg, uint64)",
		"simple_aggregate_function(any, nullable(string))",
	],
	...[
		"simple_aggregate_function(sum, int32)",
		"simple_aggregate_function(max, string)",
		"simple_aggregate_function(group_array_array, array(int8))",
	],
	...[
		"nested(a int8, b string)",
		"nested(a int8)",
		"nested()",
		"nested",
		"nested(int8)",
		"nested(a nested(b int8))",
		"point",
		"ring",
		"polygon",
	],
	...["multi_polygon", "Point", "set(int8)", "function(int8)", "int8 null", "int8 not null", "array(int8 null)", "tuple(a int8 null)"],
];

const nested = [
	...["nullable(int32)", "array(array(nullable(string)))", "tuple(a int8, b tuple(c nullable(int8), `d.e` array(string)))"],
	...[
		"tuple(int8, nullable(string))",
		"map(string, nullable(int32))",
		"map(low_cardinality(string), array(tuple(x int8, y nullable(string))))",
	],
	"variant(int32, array(nullable(string)), tuple(a int8, `b c` nullable(string)), low_cardinality(string), map(string, int8))",
	...["array(variant(int8, array(string)))", "dynamic", "json", "json(a.b int64, c array(json), SKIP x)"],
	"json(z int8, a.b.c nullable(string), m map(string, int8), d dynamic, `q w` tuple(int8, nullable(int8)))",
	...["array(json(a int8, b array(json)))", "tuple(a json, b dynamic)", "variant(json(a int8), string)"],
	...["map(string, json(a int8))", "low_cardinality(nullable(string))", "array(low_cardinality(nullable(string)))"],
	...["tuple(a tuple(b tuple(c array(int8))))", "array(tuple(`a.b` int8, c array(tuple(d int8))))", "json(a json(b json(c int8)))"],
	...[
		"variant(datetime('UTC'), decimal(9, 2), enum8('a.b' = 1))",
		"aggregate_function(sum, int8)",
		"tuple(`a``b` int8, `x.y` nullable(int8))",
	],
];

const quote = (text: string): string => `'${text.replace(/[\\']/g, "\\$&")}'`;
const errorOf = (text: string): string =>
	text
		.replace(/^Code: (\d+)\. DB::(Parsing)?Exception: /, "$1 ")
		.replace(/: (While|while) [\s\S]*$/, "")
		.replace(/\.* \([A-Z_]+\) \(version [\s\S]*$/, "");

const file = process.argv[2]?.startsWith("--save=") ? process.argv[2].slice(7) : undefined;
const lines: string[] = [];
let failures = 0;

function compare(kind: "name" | "subcolumns", type: string, here: string, there: string): void {
	lines.push(JSON.stringify([kind, type, there]));
	if (here === there) return;
	failures++;
	console.log(`${kind} of ${type}\n  here   ${here}\n  Proton ${there}`);
}

const loose = {
	allow_suspicious_low_cardinality_types: "1",
	allow_suspicious_variant_types: "1",
	allow_suspicious_fixed_string_types: "1",
	flatten_nested: "0",
};
for (const type of names) {
	const { text, code } = await reference(`select to_type_name(default_value_of_type_name(${quote(type)}))`, "TSVRaw", loose);
	compare("name", type, typeNameHere(type), code ? errorOf(text) : text.trimEnd());
}
for (const type of nested) {
	await reference("drop stream if exists fmt_subcolumns");
	const made = await reference(`create stream fmt_subcolumns (c ${type}) engine = Memory`, "TSV", loose);
	if (made.code) throw new Error(made.text);
	const { text } = await reference("describe fmt_subcolumns settings describe_include_subcolumns = 1", "JSONCompactEachRow");
	const rows = text
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line) as (string | number | boolean)[])
		.filter((row) => row.at(-1) === 1 || row.at(-1) === true);
	compare("subcolumns", type, subcolumnsHere(type), rows.map(([name, found]) => `${name} ${found}`).join("; "));
}
await reference("drop stream if exists fmt_subcolumns");
if (file) writeFileSync(file, `${lines.join("\n")}\n`);
console.log(`${lines.length} checks, ${failures} failures`);
