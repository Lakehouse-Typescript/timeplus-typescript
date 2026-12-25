/** Names, combinators, types of states and errors, as Proton 3.0.33 has them. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AggregateFunctionType,
	createGroups,
	getAggregateFunction,
	isAggregateFunctionName,
	stateTypeOf,
	valueParameter,
} from "../../src/aggregates/index.ts";
import { normalQuantileAbove } from "../../src/aggregates/distributions.ts";
import type { Value } from "../../src/columns/index.ts";
import { ByteReader } from "../../src/common/bytes.ts";
import type { DbError } from "../../src/common/errors.ts";
import { parseType } from "../../src/types/index.ts";
import { columnOf, stateOf, textOf } from "./samples.ts";

const get = (name: string, types: readonly string[], ...parameters: Value[]) =>
	getAggregateFunction(
		name,
		types.map((type) => parseType(type)),
		parameters,
	);

function bytesOf(hex: string): Uint8Array {
	return Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}

test("names", () => {
	for (const name of [
		"sum",
		"SUM",
		"GROUP_ARRAY",
		"count_if",
		"quantiles",
		"unique_exact_merge_state",
		"sum_or_null_if_array",
		"__sum_retract",
	]) {
		assert.equal(isAggregateFunctionName(name), true, name);
	}
	for (const name of ["summ", "_if", "sum_iff", "plus", "COUNT_"]) assert.equal(isAggregateFunctionName(name), false, name);
});

test("errors", () => {
	const half = valueParameter(0.5, parseType("float64"));
	const errors: readonly (readonly [
		name: string,
		types: readonly string[],
		parameters: readonly Value[],
		code: number,
		message: string,
	])[] = [
		["summ", ["int32"], [], 63, "Unknown aggregate function summ. Maybe you meant: ['sum']"],
		["sum", ["string"], [], 43, "Illegal type string of argument for aggregate function sum"],
		["sum", ["int8", "int8"], [], 42, "Aggregate function sum requires single argument"],
		["sum", ["int8"], [1], 133, "Aggregate function sum cannot have parameters"],
		["sum_if", ["uint8"], [], 42, "Aggregate function sum requires single argument"],
		["sum_if", ["int8", "string"], [], 43, "Illegal type string of last argument for aggregate function with _if suffix"],
		["sum_array", ["uint8"], [], 43, "Illegal type uint8 of argument for aggregate function with _array suffix. Must be array"],
		["sum_for_each", ["uint8"], [], 43, "Illegal type uint8 of argument for aggregate function with _for_each suffix. Must be array"],
		[
			"sum_merge",
			["uint8"],
			[],
			43,
			"Illegal type uint8 of argument for aggregate function with _merge suffix. It must be AggregateFunction(...)",
		],
		["sum_resample", ["uint8", "uint8"], [1, 10], 42, "Incorrect number of parameters for aggregate function with _resample suffix"],
		["quantile", ["uint8"], [valueParameter(2, parseType("float64"))], 12, "Quantile level is out of range [0..1]"],
		["quantile", ["uint8"], ["a"], 70, "Cannot convert String to double"],
		["quantile_exact", ["uint8"], [half, half], 42, "Aggregate function quantile_exact require one parameter or less"],
		["count", ["uint8", "uint8"], [], 42, "Aggregate function count requires zero or one argument"],
		["group_array", ["uint8"], [0], 36, "Parameter for aggregate function group_array should be positive number"],
		["avg", ["date"], [], 43, "Illegal type date of argument for aggregate function avg"],
		["arg_min", ["uint8"], [], 42, "Aggregate function arg_min requires two arguments"],
		["unique", [], [], 42, "Incorrect number of arguments for aggregate function unique"],
		["top_k", ["uint8"], [0], 69, "Parameter 0 is illegal for aggregate function 'top_k'"],
	];
	for (const [name, types, parameters, code, message] of errors) {
		assert.throws(
			() => get(name, types, ...parameters),
			(error: DbError) => {
				assert.deepEqual([error.code, error.message.replace(/\.$/, "")], [code, message]);
				return true;
			},
			name,
		);
	}
});

test("types of states", () => {
	const names: readonly (readonly [name: string, types: readonly string[], type: string])[] = [
		["sum_if_state", ["nullable(int32)", "uint8"], "aggregate_function(sum_if, nullable(int32), uint8)"],
		["sum_map_state", ["array(int8)", "array(int8)"], "aggregate_function(1, sum_map, array(int8), array(int8))"],
		["median_state", ["uint64"], "aggregate_function(quantile, uint64)"],
		["count_state", ["uint8"], "aggregate_function(count, uint8)"],
		["sum_or_null_state", ["int8"], "aggregate_function(sum_or_null, int8)"],
		["sum_simple_state", ["int32"], "simple_aggregate_function(sum, int64)"],
		["any_state", ["low_cardinality(string)"], "aggregate_function(any, string)"],
	];
	for (const [name, types, expected] of names) assert.equal(get(name, types).resultType.name, expected);
	for (const name of [
		"aggregate_function(quantile(1.), uint64)",
		"aggregate_function(quantiles(0.1, 0.2), uint64)",
		"aggregate_function(count)",
	]) {
		const type = parseType(name) as AggregateFunctionType;
		assert.equal(type.name, name);
		assert.equal(stateTypeOf(type.function).name, name);
	}
});

test("parameters in the names of states", () => {
	const uuid = 1n << 64n;
	const names: readonly (readonly [type: string, value: Value, parameter: string])[] = [
		["float64", 1, "1."],
		["decimal(9, 2)", 150, "'1.5'"],
		["uuid", uuid, "'00000000-0000-0000-0000-000000000001'"],
		["tuple(decimal(9, 2), uuid)", [150, uuid], "('1.5', '00000000-0000-0000-0000-000000000001')"],
		["array(date)", [18262], "[18262]"],
		["int256", 1n, "1"],
	];
	for (const [typeName, value, parameter] of names) {
		const type = parseType(typeName);
		const aggregate = getAggregateFunction("group_array_insert_at_state", [type, parseType("uint8")], [valueParameter(value, type)]);
		assert.equal(aggregate.resultType.name, `aggregate_function(group_array_insert_at(${parameter}), ${typeName}, uint8)`);
	}
});

test("states of Proton can be read, merged and written again", () => {
	const states: readonly (readonly [type: string, first: string, second: string, merged: string, value: string])[] = [
		["sum, int32", "0300000000000000", "FEFFFFFFFFFFFFFF", "0100000000000000", "1"],
		["sum, nullable(int32)", "010100000000000000", "00", "010100000000000000", "1"],
		["avg_weighted, float64, uint8", "060000000000000004", "000000000000000000", "060000000000000004", "1.5"],
		["unique_exact, uint8", "020102", "020203", "03010203", "3"],
		[
			"sum_map_filtered([1, 3]), array(uint8), array(uint8)",
			"02010400000000000000030600000000000000",
			"00",
			"02010400000000000000030600000000000000",
			"([1,3],[4,6])",
		],
	];
	for (const [type, first, second, merged, value] of states) {
		const aggregate = (parseType(`aggregate_function(${type})`) as AggregateFunctionType).function;
		const [state, other] = [first, second].map((hex) => aggregate.deserialize(new ByteReader(bytesOf(hex))));
		aggregate.merge(state, other);
		assert.equal(stateOf(aggregate, state), merged, type);
		const output = aggregate.resultType.builder(1);
		aggregate.result(state, output);
		assert.equal(textOf(aggregate.resultType, output.finish()), value, type);
	}
});

test("rows of a changelog are taken out again", () => {
	const delta = Int8Array.of(1, 1, 1, -1);
	const results: readonly (readonly [name: string, type: string, values: readonly Value[], value: string])[] = [
		["__sum_retract", "int32", [5, 7, 9, 7], "14"],
		["__avg_retract", "float64", [1, 5, 2, 5], "1.5"],
		["__max_retract", "string", ["a", "c", "b", "c"], "b"],
		["__min_retract", "int32", [3, 1, 2, 1], "2"],
		["__unique_retract", "int32", [1, 2, 2, 2], "2"],
		["__group_array_sorted_retract", "string", ["b", "a", "cc", "a"], "['b','cc']"],
		["__sum_retract_distinct_retract", "int32", [5, 7, 7, 7], "12"],
	];
	for (const [name, type, values, value] of results) {
		const aggregate = name.startsWith("__group") ? get(name, [type, "int8"], 3) : get(name, [type, "int8"]);
		const columns = [columnOf(parseType(type), values), columnOf(parseType("int8"), Array.from(delta))];
		const states = createGroups(aggregate);
		states.addToOne(0, columns, 0, 3, delta);
		states.addToOne(0, columns, 3, 4, delta);
		states.ensure(2);
		states.add(new Uint32Array(4).fill(1), columns, 0, 4, delta);
		const all = states.results(Uint32Array.of(0, 1));
		assert.deepEqual([textOf(aggregate.resultType, all, 0), textOf(aggregate.resultType, all, 1)], [value, value], name);
	}
});

test("quantiles of the normal distribution", () => {
	assert.equal(normalQuantileAbove(0.025), 1.9599639845400545);
	assert.equal(normalQuantileAbove(0.5), 0);
	assert.throws(() => normalQuantileAbove(0), /Error in function boost::math::erfc_inv<double>\(double, double\): Overflow Error/);
	assert.throws(() => normalQuantileAbove(1), /Overflow Error/);
});
