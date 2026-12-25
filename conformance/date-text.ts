/** Compares the reading and writing of dates and times with a running Proton: node conformance/date-text.ts [rounds] */
import { decodeUtf8, encodeUtf8, stringToBytes } from "../src/common/bstr.ts";
import { ByteReader, ByteWriter } from "../src/common/bytes.ts";
import { TimeZone } from "../src/common/calendar.ts";
import * as bestEffort from "../src/common/date-best-effort.ts";
import * as text from "../src/common/date-text.ts";
import { DbError } from "../src/common/errors.ts";
import { reference } from "./reference.ts";

const rounds = Number(process.argv[2] ?? 1);
const samples = [
	"2020-01-02 03:04:05",
	"2020-01-02T03:04:05",
	"2020-01-02",
	"2020-1-2",
	"2020-1-02",
	"2020-11-2",
	"20200102",
	"2020/01/02 03:04:05",
	"2020-01-02 03:04:05.123456",
	"2020-01-02 03:04:05.123456789123",
	"1577934245",
	"1577934245.5",
	"1577934245123",
	"1577934245123456",
	"1577934245123456789",
	"99999999999999999999999",
	"-1577934245.123456",
	"-12.5",
	"-0.5",
	"1.23",
	"12",
	".5",
	"-",
	"",
	" 2020-01-02",
	"1965-12-12 12:12:12.123",
	"1969-12-31 23:59:59.5",
	"1899-12-31 00:00:00",
	"2299-12-31 23:59:59.999",
	"2300-01-01 00:00:00",
	"9999-12-31 23:59:59",
	"0000-00-00 00:00:00",
	"0000-00-00",
	"2020-13-01 00:00:00",
	"2020-02-31 00:00:00",
	"2020-02-31",
	"2020-01-02 25:61:61",
	"2020-01-02 03:04",
	"2020-01-02 03:04:05Z",
	"2020-01-02T03:04:05+03:00",
	"2020-01-02 03:04:05 -0330",
	"2020-01-02 03:04:05 PM",
	"2020-01-02 12:04:05 AM",
	"2 Jan 2020 3:04",
	"Thu, 02 Jan 2020 03:04:05 GMT",
	"Thu, 02 Jan 2020 03:04:05 MSK",
	"02/01/2020",
	"02/13/2020",
	"13/02/2020 03:04",
	"02-Jan-2020",
	"02-January-20 3:4:5",
	"02.01.70",
	"02.01.69",
	"202001",
	"202001 030405",
	"20200102030405",
	"20200102T030405",
	"20200102-030405",
	"20200102+030405",
	"2020",
	"2020 Jan 2",
	"Jan 2020",
	"2020-01-02, 03:04:05",
	"2020-01-02,",
	"03:04:05",
	"3:4",
	"01-Jan2020",
	"2020:01:02",
	"2020.01.02 03.04",
	"2020-01-02 03:04:05.1.2",
	"2020-01-02 03:04:05 UTC+3",
	"tomorrow",
	"1/2/3",
	"1 2 3",
	"2015-03-29 02:30:00",
	"2015-10-25 02:30:00",
	"2020-01-02 03:04:05 +1",
	"2020-01-02 03:04:05 +123",
	"2020-01-02 03:04:05 +12345",
	"é020-01-02 03:04:05",
	"2020-0a-01 0b:00:00",
];

const alphabet = "0123456789012345678901234567890123456789---:::///...,,  TZ+APMamJanFebMonUTC";
const pick = <T>(list: ArrayLike<T>): T => list[Math.floor(Math.random() * list.length)]!;

/** Changes some characters of a sample. */
function mutate(sample: string): string {
	let result = sample;
	for (let i = Math.floor(Math.random() * 3); i >= 0; i--) {
		const at = Math.floor(Math.random() * (result.length + 1));
		const kind = Math.random();
		if (kind < 0.35) result = result.slice(0, at) + pick(alphabet) + result.slice(at + 1);
		else if (kind < 0.6) result = result.slice(0, at) + result.slice(at + 1);
		else if (kind < 0.85) result = result.slice(0, at) + pick(alphabet) + result.slice(at);
		else result += ` ${pick(samples)}`;
	}
	return result;
}

interface Case {
	name: string;
	/** The call on the server, for the text `s` and the zone. */
	sql: (zone: string) => string;
	read: (input: ByteReader, zone: TimeZone) => number | bigint | undefined;
	/** Whether a date may be followed by a time. */
	date?: boolean;
}

const clamp = (seconds: number) => Math.min(Math.max(seconds, 0), 0xffff_ffff);
const cases: Case[] = [
	{ name: "date", sql: () => "to_int32(to_date16(s))", read: (input) => text.readDateText(input), date: true },
	{ name: "date32", sql: () => "to_int32(to_date32(s))", read: (input) => text.readDate32Text(input), date: true },
	{
		name: "datetime",
		sql: (zone) => `to_uint32(to_datetime(s, ${zone}))`,
		read: (input, zone) => clamp(text.readDateTimeText(input, zone)),
	},
	...[0, 3, 6, 9].map((scale) => ({
		name: `datetime64(${scale})`,
		sql: (zone: string) => `reinterpret_as_int64(to_datetime64(s, ${scale}, ${zone}))`,
		read: (input: ByteReader, zone: TimeZone) => text.readDateTime64Text(input, scale, zone),
	})),
	{ name: "date?", sql: () => "to_int32(to_date_or_null(s))", read: (input) => text.tryReadDateText(input), date: true },
	{ name: "date32?", sql: () => "to_int32(to_date32_or_null(s))", read: (input) => text.tryReadDate32Text(input), date: true },
	{
		name: "datetime?",
		sql: (zone) => `to_uint32(to_datetime_or_null(s, ${zone}))`,
		read: (input, zone) => {
			const seconds = text.tryReadDateTimeText(input, zone);
			return seconds === undefined ? undefined : (seconds % 2 ** 32) >>> 0;
		},
	},
	...[1, 3, 9].map((scale) => ({
		name: `datetime64(${scale})?`,
		sql: (zone: string) =>
			`reinterpret_as_int64(assume_not_null(to_datetime64_or_null(s, ${scale}, ${zone}) as x)) as y, if(is_null(x), null, y)`,
		read: (input: ByteReader, zone: TimeZone) => text.tryReadDateTime64Text(input, scale, zone),
	})),
	...[false, true].flatMap((american): Case[] => {
		const us = american ? "_us" : "";
		return [
			{
				name: `best_effort${us}`,
				sql: (zone) => `to_uint32(parse_datetime_best_effort${us}(s, ${zone}))`,
				read: (input, zone) => clamp(bestEffort.parseDateTimeBestEffort(input, zone, american)),
			},
			{
				name: `best_effort${us}?`,
				sql: (zone) => `to_uint32(parse_datetime_best_effort${us}_or_null(s, ${zone}))`,
				read: (input, zone) => {
					const seconds = bestEffort.tryParseDateTimeBestEffort(input, zone, american);
					return seconds === undefined ? undefined : clamp(seconds);
				},
			},
			...[2, 9].map((scale) => ({
				name: `best_effort${us}64(${scale})`,
				sql: (zone: string) => `reinterpret_as_int64(parse_datetime64_best_effort${us}(s, ${scale}, ${zone}))`,
				read: (input: ByteReader, zone: TimeZone) => bestEffort.parseDateTime64BestEffort(input, scale, zone, american),
			})),
		];
	}),
];

/** The same check that Proton makes for what is left after a value. */
function allRead(input: ByteReader, date: boolean): boolean {
	if (input.atEnd) return true;
	if (!date || (input.peek() !== 32 && input.peek() !== 84)) return false;
	if (input.end === 19) return true;
	if (input.end < 21 || input.bytes[19] !== 46) return false;
	return input.bytes.subarray(20).every((byte) => byte >= 48 && byte <= 57);
}

function mine(test: Case, value: string, zone: TimeZone): string {
	const input = new ByteReader(stringToBytes(encodeUtf8(value)));
	try {
		const result = test.read(input, zone);
		if (allRead(input, test.date ?? false)) return result === undefined ? "\\N" : String(result);
		return test.name.endsWith("?") ? "\\N" : "error 6";
	} catch (error) {
		if (!(error instanceof DbError)) throw error;
		return `error ${error.code}: ${decodeUtf8(error.message)}`;
	}
}

const quote = (value: string) => `'${value.replace(/[\\']/g, "\\$&").replaceAll("\0", "\\0")}'`;
let failures = 0;
let compared = 0;
function check(what: string, expected: string, actual: string): void {
	compared++;
	if (expected === actual) return;
	if (failures++ < 30) console.log(`${what}\n  proton ${expected}\n  here   ${actual}`);
}

for (let round = 0; round < rounds; round++) {
	const zoneName = pick(["UTC", "Europe/Berlin", "America/New_York", "Asia/Kolkata", "Europe/Amsterdam"]);
	const zone = TimeZone.get(zoneName);
	const values = round === 0 ? samples : Array.from({ length: 200 }, () => mutate(pick(samples)));
	for (const test of cases) {
		if (test.name.endsWith("?")) {
			const sql = `SELECT ${test.sql(quote(zoneName))} FROM (SELECT array_join([${values.map(quote).join()}]) AS s)`;
			const { text, code } = await reference(sql, "TSV");
			if (code !== 0) throw new Error(`${test.name}: ${text}`);
			const lines = text.split("\n");
			for (const [i, value] of values.entries()) {
				check(`${test.name} ${zoneName} ${JSON.stringify(value)}`, lines[i]!.split("\t").at(-1)!, mine(test, value, zone));
			}
			continue;
		}
		const results = await Promise.all(
			values.map(async (value) => {
				const { text, code } = await reference(`WITH ${quote(value)} AS s SELECT ${test.sql(quote(zoneName))}`, "TSV");
				if (code === 0) return text.trim();
				const message =
					/DB::(?:Parsing)?Exception: (.*?)(?:: (?:while|While|In scope)|\. \(|: Cannot parse \w+(?:\([^)]*\))? from string)/s.exec(
						text,
					)?.[1] ?? text;
				return code === 6 ? "error 6" : `error ${code}: ${message}`;
			}),
		);
		for (const [i, value] of values.entries()) {
			check(`${test.name} ${zoneName} ${JSON.stringify(value)}`, results[i]!, mine(test, value, zone));
		}
	}

	// Writing, also far outside of the calendar.
	const numbers = Array.from({ length: 200 }, () => {
		const size = pick([0n, 1000n, 10n ** 9n, 10n ** 10n, 2n ** 63n]);
		return BigInt.asIntN(
			64,
			BigInt(Math.floor((Math.random() * 2 - 1) * 2 ** 30)) * (size / 2n ** 30n + 1n) + BigInt(Math.floor(Math.random() * 1e9)),
		);
	});
	for (const scale of [0, 1, 3, 4, 6, 9]) {
		const type = `datetime64(${scale}, ${quote(zoneName)})`;
		const sql = `SELECT reinterpret(array_join([${numbers.map((value) => `${value}`).join()}]::array(int64)), ${quote(type)})`;
		for (const [format, write] of [
			["simple", (output: ByteWriter, value: bigint) => text.writeDateTime64Text(output, value, scale, zone)],
			["iso", (output: ByteWriter, value: bigint) => text.writeDateTime64Iso(output, value, scale)],
			["unix_timestamp", (output: ByteWriter, value: bigint) => text.writeDateTime64Unix(output, value, scale)],
		] as const) {
			const answer = await reference(sql, "TSV", { date_time_output_format: format });
			if (answer.code !== 0) throw new Error(answer.text);
			const lines = answer.text.split("\n");
			for (const [i, value] of numbers.entries()) {
				const output = new ByteWriter();
				write(output, value);
				check(`${format} ${type} ${value}`, lines[i]!, output.toString());
			}
		}
	}
}
console.log(`${compared} values compared, ${failures} differ`);
