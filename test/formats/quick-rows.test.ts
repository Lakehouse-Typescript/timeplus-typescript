import assert from "node:assert/strict";
import { after, test } from "node:test";
import { masked, writeLocally } from "../../conformance/write-locally.ts";
import { Block, type Header } from "../../src/common/block.ts";
import { bytesToString } from "../../src/common/bstr.ts";
import { kernels, useKernels } from "../../src/common/kernels/index.ts";
import { LocalEngine } from "../../src/engine.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import { powersOfTen } from "../../src/serialization/powers-of-ten.ts";
import { float32Text, float64Text } from "../../src/serialization/write-text.ts";

const session = new Session(new LocalEngine(), "");

async function ask(sql: string): Promise<{ header: Header; blocks: Block[] }> {
	const context = new QueryContext(session);
	const { header, rows } = await executeQuery(sql, context);
	const blocks: Block[] = [];
	for await (const { columns, rows: count } of rows!) {
		blocks.push(
			new Block(
				header!.map((column, i) => ({ ...column, column: columns[i]! })),
				count,
			),
		);
	}
	context.finish();
	return { header: header!, blocks };
}

const formats: readonly [format: string, settings?: Record<string, string>][] = [
	["TabSeparated"],
	["TabSeparatedRaw"],
	[
		"TabSeparated",
		{ output_format_tsv_crlf_end_of_line: "1", output_format_decimal_trailing_zeros: "1", format_tsv_null_representation: "" },
	],
	["CSV"],
	["CSV", { format_csv_delimiter: ";", output_format_csv_crlf_end_of_line: "1", format_csv_null_representation: "nothing at all here" }],
	["JSONEachRow"],
	[
		"JSONEachRow",
		{ output_format_json_quote_64bit_integers: "1", output_format_json_quote_64bit_floats: "1", output_format_json_quote_decimals: "1" },
	],
	["JSONEachRow", { output_format_json_escape_forward_slashes: "1", output_format_json_quote_denormals: "1" }],
	["JSONCompactEachRow"],
	["JSON"],
	["Values"],
	["TSV", { date_time_output_format: "iso" }],
];

after(() => useKernels(true));

/** Writes the result of a query with and without kernels. */
async function compare(sql: string): Promise<void> {
	const written = await ask(sql);
	for (const [format, settings = {}] of formats) {
		const [quick, slow] = [true, false].map((use) => {
			useKernels(use);
			return masked(writeLocally(format, written, settings, ""));
		});
		assert.ok(quick!.length > 1000, quick);
		assert.equal(quick, slow, `${format} ${JSON.stringify(settings)}: ${sql}`);
	}
	useKernels(true);
}

const types = [
	"int8, int16, int32, int64, uint8, uint16, uint32, uint64",
	"float32, float64, bool, nullable(bool), nullable(float64)",
	"string, nullable(string), fixed_string(5), array(string)",
	"date, date32, datetime('UTC'), datetime('Europe/Berlin'), nullable(datetime('Asia/Kolkata')), nullable(date)",
	"datetime64(0, 'UTC'), datetime64(3, 'America/New_York'), datetime64(6, 'UTC'), nullable(datetime64(9, 'Europe/London'))",
	"decimal(9, 0), decimal(9, 4), decimal(18, 0), decimal(18, 10), decimal(18, 18), nullable(decimal(18, 1)), decimal(38, 5)",
	"uuid, array(uint32), tuple(uint8, float64), nullable(int64), nullable(uint8), int128",
];
for (const list of types) {
	test(`columns of ${list} are written alike in both ways`, async () => {
		const names = list.split(/, (?=[a-z])(?![^()]*\))/).map((type, i) => `c${i} ${type}`);
		await compare(`SELECT * FROM generate_random('${names.join(", ").replaceAll("'", "\\'")}', 1, 40, 5) LIMIT 5000`);
	});
}

test("columns have the same texts in both ways", async () => {
	const types =
		"date, date32, datetime('UTC'), datetime64(6, 'Europe/Berlin'), float32, float64, decimal(18, 7), decimal(9, 2), bool, uuid";
	const names = types.split(/, (?=[a-z])(?![^()]*\))/).map((type, i) => `c${i} ${type}`);
	const table = `generate_random('${names.join(", ").replaceAll("'", "\\'")}', 2, 10, 5)`;
	const sql = `SELECT ${names.map((_, i) => `to_string(c${i}), concat(to_string(c${i}), '!')`).join(", ")} FROM ${table} LIMIT 9000`;
	const texts: string[] = [];
	for (const use of [true, false]) {
		useKernels(use);
		texts.push(writeLocally("TSVRaw", await ask(sql), {}, ""));
	}
	useKernels(true);
	assert.ok(texts[0]!.length > 1_000_000);
	assert.equal(texts[0], texts[1]);
});

test("special values are written alike in both ways", async () => {
	const texts =
		"'', 'a\\tb', '\\'', '\"', '\\\\', 'a/b', '\\u2028', 'x\\u2029y', '\\u2027', 'café', '\\0\\x01\\x1f', 'sixteen letters!', 'one more than 16\"'";
	const rows = "FROM numbers(3000)";
	for (const columns of [
		`[${texts}][1 + number % 13] AS a, concat(repeat('x', number % 40), a, 'y') AS b, if(number % 4 = 0, null, b) AS c`,
		"cast(['a', 'b\"', 'c\\n'][1 + number % 3], 'low_cardinality(string)') AS a, cast(if(number % 5 = 0, null, 'x'), 'low_cardinality(nullable(string))')",
		"cast(number % 9, 'low_cardinality(uint8)'), cast(number, 'low_cardinality(string)')",
		"to_datetime(number * 3600, 'Europe/Berlin'), to_datetime64(number * 1800 - 0.5, 9, 'America/New_York'), to_datetime64('1900-01-01 00:00:01', 3, 'UTC') + number",
		"to_int64(number) - 1500 AS a, to_int64(['0', '-1', '9223372036854775807', '-9223372036854775808'][1 + number % 4]) AS b, to_uint64(18446744073709551615 - number)",
		"to_decimal64(number - 10, 3) / 1000 AS a, to_decimal32(number, 4), to_decimal64(0, 18), [1 / 0, -1 / 0, 0 / 0, 1.5][1 + number % 4]",
		"number % 2 = 0 AS a, cast(a, 'bool') AS b, repeat('long ', number % 500) AS c",
	]) {
		await compare(`SELECT ${columns} ${rows}`);
	}
});

test("rows with very long texts are written alike in both ways", async () => {
	await compare("SELECT number, repeat('ab\\n', if(number = 40, 700000, 1)) FROM numbers(100)");
});

test("floats have the fewest digits", () => {
	const quick = kernels()!;
	const count = 2048;
	const powers = powersOfTen();
	const note = 8 * count + powers.length;
	const endsAt = note + 80;
	const textsAt = endsAt + 4 * count;
	const memory = quick.bytes(textsAt + 30 * count);
	memory.set(powers, 8 * count);
	const bits = new Uint32Array(memory.buffer, 0, 2 * count);
	const ends = new Uint32Array(memory.buffer, endsAt, count);
	let state = 1;
	const random = (): number => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
	const check = (isSingle: boolean): void => {
		const values = isSingle ? new Float32Array(memory.buffer, 0, count) : new Float64Array(memory.buffer, 0, count);
		quick.run.floats_write(0, count, isSingle ? 1 : 0, 8 * count, note, endsAt, textsAt);
		for (let i = 0, start = 0; i < count; start = ends[i++]!) {
			const expected = isSingle ? float32Text(values[i]!) : float64Text(values[i]!);
			assert.equal(bytesToString(memory.subarray(textsAt + start, textsAt + ends[i]!)), expected);
		}
	};
	for (const isSingle of [false, true]) {
		for (let round = 0; round < 20; round++) {
			for (let i = 0; i < bits.length; i++) bits[i] = random();
			check(isSingle);
		}
		const values = isSingle ? new Float32Array(memory.buffer, 0, count) : new Float64Array(memory.buffer, 0, count);
		for (let i = 0; i < count; i++) values[i] = 2 ** (i - 1074);
		check(isSingle);
		for (let i = 0; i < count; i++) values[i] = Number(`${(i % 3) + 1}e${(i % 640) - 325}`);
		check(isSingle);
		for (let i = 0; i < count; i++) values[i] = (i - 1000) / 10 ** (i % 9);
		check(isSingle);
	}
});
