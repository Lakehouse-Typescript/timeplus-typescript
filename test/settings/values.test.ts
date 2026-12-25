import assert from "node:assert/strict";
import { test } from "node:test";
import { DbError } from "../../src/common/errors.ts";
import { mapOf, type SettingConstant } from "../../src/common/setting-values.ts";
import { Settings } from "../../src/common/settings.ts";

function setTo(name: string, value: string | SettingConstant): string {
	const settings = new Settings();
	if (typeof value === "string") settings.set(name, value);
	else settings.setConstant(name, value);
	return settings.string(name);
}

const fails = (name: string, value: string | SettingConstant, codeName: string, message: RegExp): void =>
	assert.throws(
		() => setTo(name, value),
		(error) => error instanceof DbError && error.codeName === codeName && message.test(error.message),
	);

test("whole numbers have signs and sizes", () => {
	assert.equal(setTo("max_rows_to_read", "5k"), "5000");
	assert.equal(setTo("max_rows_to_read", "5ki"), "5120");
	assert.equal(setTo("max_rows_to_read", "+7"), "7");
	assert.equal(setTo("checkpoint_interval", "-3"), "-3");
	assert.equal(setTo("max_rows_to_read", "18446744073709551616"), "0");
	fails("max_rows_to_read", "-5", "CANNOT_PARSE_NUMBER", /must not contain '-'/);
	fails("max_rows_to_read", "5m", "CANNOT_PARSE_INPUT_ASSERTION_FAILED", /before: 'm'$/);
	fails("max_rows_to_read", "", "ATTEMPT_TO_READ_AFTER_EOF", /after eof/);
});

test("times keep whole units", () => {
	assert.equal(setTo("max_execution_time", { type: "float64", value: 1.5 }), "1");
	assert.equal(setTo("max_execution_time", { type: "int64", value: -1n }), "18446744073708");
});

test("flags, fractions and threads", () => {
	assert.equal(setTo("extremes", "TRUE"), "1");
	assert.equal(setTo("extremes", { type: "uint64", value: 2n }), "1");
	fails("extremes", "yes", "CANNOT_PARSE_BOOL", /'yes'/);
	assert.equal(setTo("totals_auto_threshold", "0.10"), "0.1");
	assert.equal(setTo("totals_auto_threshold", "1e30"), "1e30");
	assert.equal(setTo("max_threads", "7x"), "7");
	assert.equal(setTo("max_threads", "auto"), "0");
});

test("names of choices are checked", () => {
	assert.equal(setTo("join_algorithm", "hash, auto,hash"), "hash,auto");
	fails("join_algorithm", "hash,x", "UNKNOWN_JOIN", /^Unexpected value of JoinAlgorithm: 'x'/);
	fails("union_default_mode", "all", "UNKNOWN_UNION", /'DISTINCT', 'ALL', ''/);
});

test("texts take no numbers", () => {
	fails("log_comment", { type: "uint64", value: 5n }, "BAD_GET", /^Bad get: has uint64, requested String$/);
	fails("max_rows_to_read", { type: "null", value: undefined }, "CANNOT_CONVERT_TYPE", /NULL to unsigned long/);
});

test("maps of texts", () => {
	const text = String.raw`{'a':'b\'c','d':'e'}`;
	assert.equal(setTo("additional_table_filters", String.raw`{ 'a' : 'b\'c', 'd':'e' }`), text);
	assert.deepEqual(mapOf(text), [
		["a", "b'c"],
		["d", "e"],
	]);
	fails("additional_table_filters", "x", "CANNOT_PARSE_INPUT_ASSERTION_FAILED", /expected '\{' before: 'x'/);
});

test("a user changes only what gets another value, and the last value of a name counts", () => {
	const settings = new Settings([["max_threads", "3"]]);
	settings.change([
		["join_use_nulls", "0"],
		["max_threads", "3"],
		["log_queries_probability", "0.999999999"],
		["extremes", "1"],
		["extremes", "false"],
		["max_query_size", "30000"],
		["log_comment", "x"],
	]);
	assert.deepEqual([...settings.changes().keys()], ["max_threads", "max_query_size", "log_comment"]);
	settings.set("max_block_size", "1");
	assert.deepEqual([...settings.orderedChanges().keys()], ["max_threads", "max_query_size", "log_comment", "max_block_size"]);
});
