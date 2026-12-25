import assert from "node:assert/strict";
import { test } from "node:test";
import { runLocally } from "../../conformance/local.ts";
import { bytesToString } from "../../src/common/bstr.ts";
import { DbError } from "../../src/common/errors.ts";

/** Calls with the type and the text of their results, or the code and the text of the error, all from a real Proton. */
const cases: Record<string, readonly (readonly [call: string, type: string, result: string])[]> = {
	rounding: [
		["to_start_of_hour('2024-03-31 03:30:00'::datetime('Europe/Berlin'))", "datetime('Europe/Berlin')", "2024-03-31 03:00:00"],
		["to_start_of_day('2024-03-31 03:30:00'::datetime('Europe/Berlin'))", "datetime('Europe/Berlin')", "2024-03-31 00:00:00"],
		["to_start_of_week('2024-01-01'::date)", "date", "2023-12-31"],
		["to_start_of_week('2024-01-01'::date, 1)", "date", "2024-01-01"],
		["to_monday('1969-12-30'::date32)", "date", "2149-06-04"],
		["to_start_of_month('2024-02-29 12:00:00'::datetime64(3, 'UTC'))", "date", "2024-02-01"],
		["to_last_day_of_month('2024-02-03'::date)", "date", "2024-02-29"],
		["to_start_of_quarter('2024-05-03'::date)", "date", "2024-04-01"],
		["to_start_of_iso_year('2021-01-02'::date)", "date", "2019-12-30"],
		["to_start_of_fifteen_minutes('2024-05-03 11:59:59'::datetime('Asia/Kathmandu'))", "datetime('Asia/Kathmandu')", "2024-05-03 11:45:00"],
		["to_start_of_interval('2024-05-03 11:59:59'::datetime('UTC'), interval 7 minute)", "datetime('UTC')", "2024-05-03 11:56:00"],
		["to_start_of_interval('2024-05-03'::date, interval 2 month)", "date", "2024-05-01"],
		["date_trunc('hour', '2024-05-03 11:59:59'::datetime('Asia/Kolkata'))", "datetime('Asia/Kolkata')", "2024-05-03 11:00:00"],
		["time_slot('2024-05-03 11:59:59'::datetime('UTC'))", "datetime('UTC')", "2024-05-03 11:30:00"],
	],
	parts: [
		["to_year('1900-01-01'::date32)", "uint16", "1900"],
		["to_iso_week('2021-01-02'::date)", "uint8", "53"],
		["to_week('2021-01-02'::date, 3)", "uint8", "53"],
		["to_year_week('2021-01-02'::date)", "uint32", "202052"],
		["to_day_of_year('2024-12-31'::date)", "uint16", "366"],
		["to_day_of_week('2024-03-31'::date)", "uint8", "7"],
		["to_hour('2024-03-31 03:30:00'::datetime('Europe/Berlin'))", "uint8", "3"],
		["to_YYYYMMDDhhmmss('2024-03-31 03:30:00'::datetime('UTC'))", "uint64", "20240331033000"],
		["to_relative_week_num('2024-03-31'::date)", "uint32", "2830"],
		["timezone_offset('2024-07-01 00:00:00'::datetime('Australia/Lord_Howe'))", "int32", "37800"],
		["date_name('month', '2024-03-31'::date)", "string", "March"],
		["month_name('2024-02-29'::date)", "string", "February"],
		["timezone_of('2024-07-01 00:00:00'::datetime('Asia/Tokyo'))", "string", "Asia/Tokyo"],
	],
	arithmetic: [
		["add_months('2024-01-31'::date, 1)", "date", "2024-02-29"],
		["add_years('2024-02-29'::date, 1)", "date", "2025-02-28"],
		["subtract_days('2024-03-01'::date, 1)", "date", "2024-02-29"],
		["add_days('2024-03-30 02:30:00'::datetime('Europe/Berlin'), 1)", "datetime('Europe/Berlin')", "2024-03-31 01:30:00"],
		["add_hours('2024-03-30 02:30:00'::datetime('Europe/Berlin'), 24)", "datetime('Europe/Berlin')", "2024-03-31 03:30:00"],
		["add_milliseconds('2024-01-01 00:00:00'::datetime('UTC'), 1500)", "datetime('UTC')", "2073-04-23 05:51:24"],
		["date_diff('month', '2024-01-31'::date, '2024-03-01'::date)", "int64", "2"],
		["age('month', '2024-01-31'::date, '2024-03-01'::date)", "int64", "1"],
		[
			"date_diff('hour', '2024-03-30 12:00:00'::datetime('Europe/Berlin'), '2024-03-31 12:00:00'::datetime('Europe/Berlin'))",
			"int64",
			"23",
		],
		[
			"time_slots('2024-01-01 11:50:00'::datetime('UTC'), 1200::uint32, 600)",
			"array(datetime('UTC'))",
			"['2024-01-01 11:50:00','2024-01-01 12:00:00','2024-01-01 12:10:00']",
		],
		["add_tuple_of_intervals('2024-01-31'::date, (interval 1 month, interval 1 day))", "date", "2024-03-01"],
	],
	making: [
		["make_date(2024, 2, 30)", "date", "2024-03-01"],
		[
			"make_date(2024, 366)",
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			"Number of arguments for function make_date doesn't match: passed 2, should be 3",
		],
		["make_date32(2299, 12, 31)", "date32", "2299-12-31"],
		["make_datetime(2024, 3, 31, 2, 30, 0, 'Europe/Berlin')", "datetime('Europe/Berlin')", "2024-03-31 01:30:00"],
		["make_datetime64(2024, 1, 2, 3, 4, 5, 678, 3, 'UTC')", "datetime64(3, 'UTC')", "2024-01-02 03:04:05.678"],
		["from_modified_julian_day(58849)", "string", "2020-01-01"],
		["to_modified_julian_day('2020-01-01')", "int32", "58849"],
		["to_modified_julian_day_or_null('2020-02-30')", "nullable(int32)", "\\N"],
		["from_unix_timestamp64_milli(1577934245678, 'UTC')", "datetime64(3, 'UTC')", "2020-01-02 03:04:05.678"],
		["to_unix_timestamp64_nano('2020-01-02 03:04:05.678'::datetime64(3, 'UTC'))", "int64", "1577934245678000000"],
		["ulid_string_to_datetime('01HNB2V7TTRJ47T0RZTQWZ7E3G', 'UTC')", "datetime64(3, 'UTC')", "2024-01-29 17:04:07.002"],
		["uuidv7_to_datetime('018f05c9-4ab8-7b86-b64e-c9f03fbd45d1'::uuid, 'UTC')", "datetime64(3, 'UTC')", "2024-04-22 12:30:29.048"],
	],
	text: [
		[
			"format_datetime('2024-02-29 13:04:05'::datetime('UTC'), '%Y-%m-%d %H:%i:%S %W %b %j %V %p %%')",
			"string",
			"2024-02-29 13:04:05 Thursday Feb 060 09 PM %",
		],
		["format_datetime('2024-02-29 13:04:05.678'::datetime64(3, 'UTC'), '%f %T', 'Asia/Tokyo')", "string", "678 22:04:05"],
		[
			"format_datetime_in_joda_syntax('2024-02-29 13:04:05'::datetime('UTC'), 'yyyy-MMM-dd EEEE h:mm a')",
			"string",
			"2024-Feb-29 Thursday 1:04 PM",
		],
		["from_unixtime(1577934245, '%Y-%m-%dT%T', 'UTC')", "string", "2020-01-02T03:04:05"],
		["parse_datetime('Thu 29 Feb 2024 01:04 PM', '%a %d %b %Y %r', 'UTC')", "datetime('UTC')", "2024-02-29 13:04:00"],
		["parse_datetime('29 Feb 2024 +0230', '%d %b %Y %z', 'UTC')", "datetime('UTC')", "2024-02-28 21:30:00"],
		[
			"parse_datetime('25', '%H', 'UTC')",
			"CANNOT_PARSE_DATETIME",
			"Value 0 for hour must be in the range [23, 0] if_hour_of_half_day=false and hour_starts_at_1=false",
		],
		["parse_datetime('2024-02-30', '%Y-%m-%d', 'UTC')", "CANNOT_PARSE_DATETIME", "Invalid date, year:2024 month:2 day:30"],
		["parse_datetime('2024x', '%Y', 'UTC')", "CANNOT_PARSE_DATETIME", "Invalid format input 2024x is malformed at x"],
		["parse_datetime_in_joda_syntax('2024 60', 'yyyy D', 'UTC')", "datetime('UTC')", "2024-02-29 00:00:00"],
		["parse_datetime_in_joda_syntax('AD 2024-9', 'G yyyy-M', 'UTC')", "datetime('UTC')", "2024-09-01 00:00:00"],
		["parse_time_delta('1yr-2mo-4w + 12 days, 3 hours : 1 minute ; 33 seconds')", "float64", "40273293"],
		["parse_time_delta('1yr-')", "BAD_ARGUMENTS", 'Invalid expression for function parse_time_delta, str: "1yr-"'],
		["format_readable_time_delta(10000000)", "string", "3 months, 24 days, 5 hours, 46 minutes and 40 seconds"],
		["format_readable_time_delta(-90061.5, 'hours')", "string", "-25 hours, 1 minute and 1 second"],
	],
};

async function run(call: string): Promise<[string, string]> {
	try {
		const answer = bytesToString(await runLocally(`SELECT ${call} AS x`, "TabSeparatedRawWithNamesAndTypes"));
		const [, type, value] = answer.split("\n") as [string, string, string];
		return [type, value];
	} catch (error) {
		if (!(error instanceof DbError)) throw error;
		return [error.codeName, error.message.replace(/: While [\s\S]*$/, "")];
	}
}

for (const [subject, calls] of Object.entries(cases)) {
	test(`${subject} of dates and times`, async () => {
		for (const [call, type, result] of calls) {
			assert.deepEqual([call, ...(await run(call))], [call, type, result]);
		}
	});
}
