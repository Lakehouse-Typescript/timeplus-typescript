import assert from "node:assert/strict";
import { test } from "node:test";
import "../../src/functions/json/index.ts";
import { ColumnConst, ColumnString } from "../../src/columns/index.ts";
import { encodeUtf8 } from "../../src/common/bstr.ts";
import { Settings } from "../../src/common/settings.ts";
import { type FunctionContext, findFunction } from "../../src/functions/function.ts";
import { types } from "../../src/types/index.ts";

const texts = [
	'{"a": 1, "b": {"c": [1, 2, 3]}}',
	'{"a": 18446744073709551615, "b": {"c": 9007199254740993}}',
	'{"a": 9007199254740993, "b": ',
	'{"a": 2, "b": {"c": "x"}}',
	'{"a": "tab\\t and \\u00e9", "b": {"c": "\\"quoted\\""}}',
	"",
	"not json",
	'{"a": [], "b": {}} {}',
	'{"a": "é", "b": {"c": "plain"}}',
	'{"a": 123456789012345678901234567890, "b": {"c": -9007199254740993}}',
	"[1, 2]",
	'\u{feff}{"a": null, "b": {"c": true}}',
].map(encodeUtf8);

const calls: readonly (readonly [string, ...string[]])[] = [
	["json_extract_raw", "a"],
	["json_extract_raw", "b", "c"],
	["json_extract_string", "a"],
	["json_extract_int", "b", "c"],
	["json_extract_uint", "a"],
	["json_type", "b"],
	["json_length"],
	["is_valid_json"],
	["json_extract_keys", "b"],
];

function call([name, ...path]: readonly [string, ...string[]], column: ColumnString, context: FunctionContext): unknown[] {
	const definition = findFunction(name)!;
	const args = [column, ...path.map((key) => new ColumnConst(ColumnString.of([key]), column.size))].map((one) => ({
		name: "",
		type: types.string,
		column: one,
		constant: one instanceof ColumnConst ? one : undefined,
	}));
	const result = definition.execute(args, definition.returnType(args, context), column.size, context);
	return Array.from({ length: column.size }, (_, row) => result.get(row));
}

for (const allow of ["1", "0"]) {
	test(`functions that share the values of texts give the same as one alone, with allow_simdjson = ${allow}`, () => {
		const context = { settings: new Settings([["allow_simdjson", allow]]) } as FunctionContext;
		const many = Array.from({ length: 50 }, (_, i) => [...texts.slice(i % 12), ...texts.slice(0, i % 12)]).flat();
		// A column that nobody has asked before, for each function.
		const wanted = calls.map((one) => call(one, ColumnString.of(many), context));
		for (let round = 0; round < 2; round++) {
			const column = ColumnString.of(many);
			assert.deepEqual(
				calls.map((one) => call(one, column, context)),
				wanted,
			);
		}
	});
}

test("the parser of a function decides about what is shared", () => {
	const [strict, tolerant] = ["1", "0"].map((allow) => ({ settings: new Settings([["allow_simdjson", allow]]) }) as FunctionContext);
	const column = ColumnString.of(['{"a": "\xff"}']);
	for (let round = 0; round < 3; round++) {
		assert.deepEqual(call(["is_valid_json"], column, strict!), [0]);
		assert.deepEqual(call(["is_valid_json"], column, tolerant!), [1]);
	}
});
