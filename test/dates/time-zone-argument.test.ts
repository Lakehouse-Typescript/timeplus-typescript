import assert from "node:assert/strict";
import { test } from "node:test";
import { call, type Given } from "./call.ts";

const zones: Given = ["string", ["UTC", "Asia/Tokyo"]];
const time: Given = ["datetime('UTC')", [1577934245, 1577934245]];
const format: Given = ["string", "%Y-%m-%d %H:%i:%S"];
const parts = [2020, 1, 2, 3, 4, 5].map((part): Given => ["int32", part]);

const mustBeConstant = (name: string) => ({
	codeName: "ILLEGAL_COLUMN",
	message: `Argument at index 2 for function ${name} must be constant`,
});
const illegalZone = (column: string) => ({
	codeName: "ILLEGAL_COLUMN",
	message: `Illegal column ${column} of time zone argument of function, must be a constant string`,
});

/** Calls whose result type has the time zone in it, so that the zone has to be known before there are rows. */
const calls: [name: string, args: Given[], error: { codeName: string; message: string }][] = [
	["parse_datetime", [["string", "2020-01-02 03:04:05"], format, zones], mustBeConstant("parse_datetime")],
	["parse_datetime", [["string", ["2020-01-02 03:04:05", ""]], format, zones], mustBeConstant("parse_datetime")],
	["parse_datetime_in_joda_syntax", [["string", "2020"], ["string", "yyyy"], zones], mustBeConstant("parse_datetime_in_joda_syntax")],
	["add_days", [time, ["int32", 1], zones], mustBeConstant("add_days")],
	["to_timezone", [time, zones], illegalZone("c2")],
	["to_start_of_hour", [time, zones], illegalZone("c2")],
	["to_start_of_day", [time, zones], illegalZone("c2")],
	["now", [zones], illegalZone("c1")],
	[
		"make_datetime",
		[...parts, zones],
		{ codeName: "ILLEGAL_TYPE_OF_ARGUMENT", message: "Argument 'timezone' for function make_datetime must be const string" },
	],
];

for (const [name, args, error] of calls) {
	test(`${name} refuses a time zone that is not constant`, () => {
		assert.throws(() => call(name, args), { name: "DbError", ...error });
	});
}
