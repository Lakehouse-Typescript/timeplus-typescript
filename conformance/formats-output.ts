// biome-ignore-all lint/suspicious/noTemplateCurlyInString: that is how the templates of the format look
/** Compares whole results in all output formats with a running Proton: `node conformance/formats-output.ts [format…]`.
 * With `--save=file` as first argument, answers are written for the unit tests. */
import { writeFileSync } from "node:fs";
import type { Header } from "../src/common/block.ts";
import { bytesToString, decodeUtf8 } from "../src/common/bstr.ts";
import { ByteReader } from "../src/common/bytes.ts";
import { allFormats } from "../src/formats/index.ts";
import { randomLiterals } from "./random-values.ts";
import { reference } from "./reference.ts";
import { blocksFrom, masked, writeLocally } from "./write-locally.ts";

interface Case {
	readonly sql: string;
	/** Queries that give the row of totals, and those of least and greatest values. */
	readonly totals?: string;
	readonly extremes?: string;
	readonly rowsBeforeLimit?: number;
	readonly settings?: Record<string, string>;
	/** Only for formats whose names fit. */
	readonly only?: RegExp;
}

const everyType =
	"-1 as a, to_uint64(18446744073709551615) as b, 1.5 as c, 'x\\ty\\n''\"\\\\/<&>|*' as `d e`, null as `f=g`, to_date('2024-02-03') as h, " +
	"to_datetime64('2024-02-03 04:05:06.789', 3, 'UTC') as i, [1, 2] as j, ['a', null] as k, (1, 'b') as l, map_cast('k', 2) as m, " +
	"to_uuid('61f0c404-5cb3-11e7-907b-a6006ad3dba0') as n, to_ipv4('1.2.3.4') as o, to_ipv6('::1') as p, true as q, to_decimal64(1.2, 3) as r, " +
	"cast('u', 'enum8(\\'u\\' = 1)') as s, to_nullable(5) as t, cast('low', 'low_cardinality(string)') as u, to_fixed_string('ab', 3) as v, " +
	"nan as w, to_interval_day(3) as x, cast((1, 'q'), 'tuple(a int32, b string)') as y";

const changingTypes =
	"number as n, multi_if(number % 5 = 0, cast(number, 'dynamic'), number % 5 = 1, cast(concat('a\\t\\'', to_string(number)), 'dynamic'), " +
	"number % 5 = 2, cast([number, 2], 'dynamic'), number % 5 = 3, cast((number, 'q'), 'dynamic'), cast(null, 'dynamic')) as d, " +
	"multi_if(number % 3 = 0, cast('v<', 'variant(string, uint64, array(string))'), number % 3 = 1, " +
	"cast(number, 'variant(string, uint64, array(string))'), cast(null, 'variant(string, uint64, array(string))')) as v, " +
	"cast(concat('{\"a\":', to_string(number), ',\"b\":{\"c\":[1,\"x\"],\"d\":', if(number % 2 = 0, 'null', '\"2020-01-02\"'), '}}'), 'json') as j, " +
	'cast(concat(\'{"a":\', to_string(number), \',"b":"x","c":2}\'), \'json(max_dynamic_paths=1, a int32)\') as k';

const wide = `'${"ab\u00e9\u4e2d\u0301\ud83d\ude00".repeat(3)}'`;
const cases: Case[] = [
	{ sql: `select ${everyType}` },
	{ sql: `select ${changingTypes} from numbers(9)` },
	{
		sql: `select ${changingTypes} from numbers(9)`,
		only: /^(RowBinary|Native|JSON)/,
		settings: {
			output_format_native_encode_types_in_binary_format: "1",
			output_format_binary_encode_types_in_binary_format: "1",
			output_format_json_quote_64bit_integers: "0",
		},
	},
	{
		sql: `select ${changingTypes} from numbers(9)`,
		only: /^(RowBinary|Native|JSON)/,
		settings: { output_format_native_write_json_as_string: "1", output_format_binary_write_json_as_string: "1" },
	},
	{ sql: "select number, to_string(number) as text from numbers(3)" },
	{ sql: "select number, to_string(number) as text from numbers(3) where number > 5" },
	{ sql: "select 1 as a where 0" },
	{ sql: "select number as n, number * 1000000 as big, to_string(number) as s, -number / 7 as f from numbers(12)" },
	{ sql: "select number from numbers(10)", settings: { max_block_size: "4", output_format_pretty_max_rows: "7" } },
	{ sql: "select number from numbers(10)", settings: { max_block_size: "4", output_format_pretty_max_rows: "8" } },
	{ sql: "select number, repeat('x', number * 5) as s from numbers(6)", settings: { output_format_pretty_max_value_width: "12" } },
	{ sql: "select number, repeat('x', number * 5) as s from numbers(6)", settings: { output_format_pretty_max_column_pad_width: "9" } },
	{ sql: `select ${wide} as \`n\u00e4me \u4e2d\`, 'a\\tb\\t\\tc' as tab, 1 as z` },
	{ sql: `select substring(${wide}, number + 1, 7) as s, number as n from numbers(20)` },
	{ sql: "select char(number * 13 % 256, number * 7 % 256, 65, number * 31 % 256) as s from numbers(64)" },
	{ sql: `select ${wide} as s`, settings: { output_format_pretty_max_value_width: "7" } },
	{ sql: `select ${wide} as s`, settings: { output_format_pretty_max_value_width: "8", output_format_pretty_color: "1" } },
	{
		sql: "select number * 123456 as n, -number * 98765.4321 as f, number % 3 as k from numbers(5)",
		settings: { output_format_pretty_color: "1", output_format_pretty_highlight_digit_groups: "1" },
	},
	{ sql: "select number, 'a' as b from numbers(11)", settings: { output_format_pretty_row_numbers: "1" } },
	{ sql: "select number, 'a' as b from numbers(3)", settings: { output_format_pretty_grid_charset: "ASCII" } },
	{
		sql: "select number % 3 as k, count() as c, 'z' as s from numbers(10) group by k with totals order by k",
		totals: "select to_uint8(0) as k, to_uint64(10) as c, 'z' as s",
	},
	{
		sql: "select number % 3 as k, count() as c from numbers(10) group by k with totals order by k",
		totals: "select to_uint8(0) as k, to_uint64(10) as c",
		extremes: "select to_uint8(if(number = 0, 0, 2)) as k, to_uint64(if(number = 0, 3, 4)) as c from numbers(2)",
		settings: { extremes: "1" },
	},
	{
		sql: "select number as a, to_string(number) as b from numbers(4)",
		extremes: "select number * 3 as a, to_string(number * 3) as b from numbers(2)",
		settings: { extremes: "1" },
	},
	{ sql: "select number as a from numbers(100) limit 3", rowsBeforeLimit: 3 },
	{
		sql: `select ${everyType}`,
		only: /JSON|OpenSearch|ElasticSearch/,
		settings: {
			output_format_json_quote_64bit_integers: "0",
			output_format_json_quote_denormals: "1",
			output_format_json_named_tuples_as_objects: "0",
			output_format_json_escape_forward_slashes: "0",
			output_format_json_pretty_print: "0",
			output_format_write_statistics: "0",
		},
	},
	{
		sql: "select number as a, to_string(number) as b from numbers(4)",
		only: /JSON/,
		settings: { output_format_json_array_of_rows: "1", http_write_exception_in_output_format: "0" },
	},
	{
		sql: "select number as a from numbers(4) where number > 9",
		only: /JSON/,
		settings: { output_format_json_array_of_rows: "1", http_write_exception_in_output_format: "0" },
	},
	{
		sql: "select number as a, to_string(number) as b, number + 1 as c from numbers(3)",
		only: /JSONObjectEachRow/,
		settings: { format_json_object_each_row_column_for_object_name: "b" },
	},
	{
		sql: "select to_string(number) as b, number as a, number + 1 as c from numbers(3)",
		only: /JSONObjectEachRow/,
		settings: { format_json_object_each_row_column_for_object_name: "b" },
	},
	{
		sql: `select ${everyType}`,
		only: /^(TSV|TabSeparated|CSV|CustomSep|TSKV|LineAs|RowBinary|Markdown)/,
		settings: {
			is_clickhouse_compatible: "1",
			output_format_tsv_crlf_end_of_line: "1",
			output_format_csv_crlf_end_of_line: "1",
			format_csv_delimiter: ";",
			output_format_markdown_escape_special_characters: "1",
			output_format_binary_encode_types_in_binary_format: "1",
			format_custom_escaping_rule: "CSV",
			format_custom_field_delimiter: "|",
			format_custom_row_before_delimiter: "<",
			format_custom_row_after_delimiter: ">",
			format_custom_row_between_delimiter: ",\n",
			format_custom_result_before_delimiter: "begin ",
			format_custom_result_after_delimiter: " end\n",
		},
	},
	...["Escaped", "Quoted", "CSV", "JSON", "XML", "Raw"].map((rule) => ({
		sql: `select ${everyType}`,
		only: /^CustomSeparated|^Template$/,
		settings: {
			format_custom_escaping_rule: rule,
			format_template_row_format: `\${a:${rule}} $$ \${3:${rule}}`,
			format_template_resultset_format: `[\${data}] \${rows:${rule}} \${rows_read:${rule}}`,
			format_template_rows_between_delimiter: ";",
		},
	})),
	{
		sql: "select number % 3 as k, count() as c from numbers(10) group by k with totals order by k",
		totals: "select to_uint8(0) as k, to_uint64(10) as c",
		extremes: "select to_uint8(if(number = 0, 0, 2)) as k, to_uint64(if(number = 0, 3, 4)) as c from numbers(2)",
		only: /^Template$/,
		settings: {
			extremes: "1",
			format_template_row_format: "${k:CSV}, ${c:Quoted}\n",
			format_template_resultset_format: "${data}totals ${totals:None}min ${min}max ${max}",
		},
	},
	...["${a}", "${a:CSV", "${a:Foo}", "$a", "${}", "${nix:CSV}", "${7:CSV}", "plain", '${`a`:CSV} ${"b":CSV}', "${a-:CSV}"].map(
		(format) => ({
			sql: "select 1 as a, 2 as b",
			only: /^Template$/,
			settings: { format_template_row_format: format, format_template_rows_between_delimiter: "\n" },
		}),
	),
	...[
		"${data} ${rows}",
		"${rows:CSV}",
		"${data:CSV}",
		"${data} ${foo}",
		"${data} ${}",
		"${data} ${99}",
		"${data} ${totals}",
		"${data} ${min}",
		"${data} ${rows_before_limit:CSV}",
	].map((format) => ({
		sql: "select 1 as a, 2 as b",
		only: /^Template$/,
		settings: { format_template_row_format: "${a:CSV}", format_template_resultset_format: format },
	})),
	{
		sql: "select 'i' as i, 'd' as d, 1 as n from numbers(2)",
		only: /Search/,
		settings: { output_format_opensearch_index_column: "i", output_format_opensearch_id_column: "d" },
	},
	{
		sql: "select 1 as n, 'i' as i, 'd' as d from numbers(2)",
		only: /Search/,
		settings: {
			output_format_opensearch_index_column: "i",
			output_format_opensearch_id_column: "d",
			output_format_opensearch_include_index_column_in_document: "1",
		},
	},
	...[
		"[to_int32(1), 5]",
		"'text'",
		"to_ipv4('1.2.3.4')",
		"to_nullable(2)",
		"['a']",
		"to_fixed_string('a', 3)",
		"(1, 2)",
		"to_int256(-1)",
		"map_cast('a', 1)",
	].map((value) => ({ sql: `select ${value} as a from numbers(2)`, only: /RawBLOB/ })),
	{ sql: "select 1 as n", only: /Search/, settings: { output_format_opensearch_index_column: "i" } },
	{ sql: "select 1 as n", only: /Search/, settings: { output_format_opensearch_id_column: "n" } },
	...[1, 2, 3].map(() => ({
		sql: `select ${["string", "nullable(float64)", "int64", "array(string)", "datetime64(3, 'UTC')", "low_cardinality(string)"]
			.map((type, i) => {
				const values = randomLiterals(type, 20);
				return `cast(array_element([${values.map((value) => `cast(${value}, '${type.replaceAll("'", "\\'")}')`).join(", ")}], number + 1), '${type.replaceAll("'", "\\'")}') as c${i}`;
			})
			.join(", ")} from numbers(20)`,
	})),
];

/** Later formats, and those whose output is never the same twice. */
const others = /^(Arrow|ArrowStream|Avro|Parquet|ORC|Protobuf.*|.*WithProgress)$/;

async function blocksOf(sql: string, settings: Record<string, string>): Promise<{ native: Uint8Array; header: Header }> {
	const { output_format_pretty_max_rows: _, ...rest } = settings;
	const answer = await reference(sql, "Native", {
		...rest,
		extremes: "0",
		output_format_native_encode_types_in_binary_format: "0",
		output_format_native_write_json_as_string: "0",
	});
	if (answer.code) throw new Error(`${sql}: ${answer.text}`);
	const [first] = blocksFrom(answer.bytes);
	if (first) return { native: answer.bytes, header: first.header };
	const empty = await reference(`select * from (${sql}) limit 0`, "RowBinaryWithNamesAndTypes");
	const { parseType } = await import("../src/types/index.ts");
	const names = new ByteReader(empty.bytes);
	const count = names.varUInt();
	const columns = Array.from({ length: count }, () => names.string());
	return { native: answer.bytes, header: columns.map((name) => ({ name, type: parseType(names.string()) })) };
}

const file = process.argv[2]?.startsWith("--save=") ? process.argv[2].slice(7) : undefined;
const wanted = new Set(process.argv.slice(file ? 3 : 2));
/** One line for each case that is written for the unit tests. */
const lines: string[] = [];
const formats = allFormats().filter(
	({ name, createOutput: create }) => create && !others.test(name) && (wanted.size === 0 || wanted.has(name)),
);
let checks = 0;
let failures = 0;

/** For the unit tests, all formats write the first two cases and these the others. */
const usualFormats = /^(TSV|CSV|JSON|JSONEachRow|XML|PrettyCompact|PrettySpace|Vertical)$/;

const show = (text: string, at: number): string => JSON.stringify(decodeUtf8(text.slice(Math.max(0, at - 40), at + 160)));

for (const [number, { sql, totals, extremes, rowsBeforeLimit, settings = {}, only }] of cases.entries()) {
	const { native, header } = await blocksOf(sql, settings);
	const more = {
		totals: totals ? (await blocksOf(totals, {})).native : undefined,
		extremes: extremes ? (await blocksOf(extremes, {})).native : undefined,
	};
	const written = {
		header,
		rowsBeforeLimit,
		blocks: blocksFrom(native),
		totals: more.totals && blocksFrom(more.totals)[0],
		extremes: more.extremes && blocksFrom(more.extremes)[0],
	};
	const answers: Record<string, string> = {};
	const isSaved = file !== undefined && !/array_element|repeat|char\(/.test(sql) && settings.max_block_size === undefined;
	for (const { name } of formats) {
		if (only && !only.test(name)) continue;
		if (name === "Template" && !settings.format_template_row_format) continue;
		const expected = await reference(sql, name, settings);
		const theirs = bytesToString(expected.bytes).replace(/^.*(?=Code: 474\.)/s, "");
		const got = writeLocally(name, written, settings, theirs);
		checks++;
		const a = masked(theirs);
		const b = masked(got);
		if (a === b || (a.startsWith("Code: ") && a.startsWith(b))) {
			if (isSaved && (only || number < 2 || usualFormats.test(name))) answers[name] = b;
			continue;
		}
		failures++;
		if (failures > 12) continue;
		let at = 0;
		while (a[at] === b[at]) at++;
		console.log(`${name}: ${sql.slice(0, 150)} ${JSON.stringify(settings)}`);
		console.log(`  expected ${show(a, at)}`);
		console.log(`  got      ${show(b, at)}`);
	}
	if (!isSaved || Object.keys(answers).length === 0) continue;
	const base64 = (bytes: Uint8Array | undefined): string | undefined => bytes && Buffer.from(bytes).toString("base64");
	const types = header.map((column) => [column.name, column.type.name]);
	lines.push(
		JSON.stringify({
			sql: sql.length > 100 ? "" : sql,
			settings,
			types,
			rowsBeforeLimit,
			native: base64(native),
			totals: base64(more.totals),
			extremes: base64(more.extremes),
			answers,
		}),
	);
}
if (file) writeFileSync(file, `${lines.join("\n")}\n`);
console.log(`${checks} checks, ${failures} failures`);
