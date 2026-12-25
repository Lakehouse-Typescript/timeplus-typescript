/** The types `aggregate_function(…)` and `simple_aggregate_function(…)` as they are written in SQL. */
import { type Value, VariantValue } from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import type { LiteralValue } from "../parser/ast.ts";
import { ArrayType, type DataType, makeType, registerType, type TypeArgument, type TypeNode } from "../types/index.ts";
import { AggregateFunctionType } from "./aggregate-function.ts";
import { getAggregateFunction, simpleAggregateFunctionType } from "./factory.ts";
import { makeStateType } from "./state-types.ts";
import { BoundAggregate } from "./support.ts";

function badParameter(arg: TypeArgument, name: string): never {
	const text = arg.kind === "type" ? arg.type.name : arg.kind;
	throw new DbError(
		"PARAMETERS_TO_AGGREGATE_FUNCTIONS_MUST_BE_LITERALS",
		`Parameters to aggregate functions must be literals. Got parameter '${text}' for function '${name}'`,
	);
}

/** Numbers in the form that parameters have in queries. */
function numberValue(text: string): Value {
	if (/^[+-]?\d+$/.test(text)) {
		const integer = BigInt(text);
		return BigInt(Number(integer)) === integer && Number.isSafeInteger(Number(integer)) ? Number(integer) : integer;
	}
	const infinite = /^([+-]?)inf/i.exec(text);
	if (infinite) return infinite[1] === "-" ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
	const value = Number(text);
	return Number.isInteger(value) ? new VariantValue("float64", value) : value;
}

function safeInteger(value: bigint): Value {
	return BigInt.asIntN(53, value) === value ? Number(value) : value;
}

/** A literal as a parameter of an aggregate function. Floats without digits after the point keep the mark that they are floats. */
export function literalParameter(literal: LiteralValue): Value {
	switch (literal.type) {
		case "null":
			return null;
		case "array":
		case "tuple":
			return literal.value.map(literalParameter);
		case "map":
			return literal.value.map((pair) => pair.map(literalParameter));
		case "float64":
			return Number.isInteger(literal.value) ? new VariantValue("float64", literal.value) : literal.value;
	}
	return typeof literal.value === "bigint" ? safeInteger(literal.value) : literal.value;
}

/** A value of a constant expression as a parameter of an aggregate function. */
export function valueParameter(value: Value, type: DataType): Value {
	if (value === null) return null;
	if (type instanceof ArrayType) return (value as Value[]).map((element) => valueParameter(element, type.nested));
	if (/^float/.test(type.id)) return Number.isInteger(value) ? new VariantValue("float64", value) : value;
	if (type.id === "bool") return Boolean(value);
	if (/^(u?int(128|256)|decimal|datetime64)/.test(type.id)) return new VariantValue(type.name, value);
	return typeof value === "bigint" ? safeInteger(value) : value;
}

function parameterOf(arg: TypeArgument, name: string): Value {
	switch (arg.kind) {
		case "number":
			return numberValue(arg.text);
		case "string":
			return arg.value;
		case "array":
			return arg.elements.map((element) => parameterOf(element, name));
		case "type":
			if (arg.type.args) break;
			if (/^null$/i.test(arg.type.name)) return null;
			if (/^(true|false)$/i.test(arg.type.name)) return arg.type.name.toLowerCase() === "true";
			break;
		case "expression":
			if (arg.expression.kind === "literal") return literalParameter(arg.expression.value);
	}
	return badParameter(arg, name);
}

function functionOf(node: TypeNode): { name: string; parameters: Value[] } {
	return { name: node.name, parameters: (node.args ?? []).map((arg) => parameterOf(arg, node.name)) };
}

function typesOf(args: readonly TypeArgument[]): DataType[] {
	return args.map((arg) => {
		if (arg.kind === "type") return makeType(arg.type);
		throw new DbError("UNEXPECTED_AST_STRUCTURE", "Unexpected AST element for data type");
	});
}

function nameArgument(arg: TypeArgument | undefined, type: string): TypeNode {
	if (arg?.kind === "type") return arg.type;
	if (arg?.kind === "expression" && arg.expression.kind === "function") {
		// a function whose arguments are not all like those of a type
		const { name, args } = arg.expression;
		return { name, args: args.map((expression) => ({ kind: "expression", expression })) };
	}
	throw new DbError(
		"BAD_ARGUMENTS",
		`Aggregate function name for data type ${type} must be passed as identifier (without quotes) or function`,
	);
}

/** Makes `aggregate_function(sum, uint8)` from what stands in the brackets. States of an older form have a version in front. */
export function aggregateFunctionTypeFromName(args: readonly TypeArgument[]): DataType {
	const [first] = args;
	if (!first) {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			"Data type aggregate_function requires parameters: version(optionally), name of aggregate function and list of data types for arguments",
		);
	}
	let version: number | undefined;
	let rest = args;
	if (first.kind === "number") {
		version = first.value;
		rest = args.slice(1);
		if (rest.length === 0) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				"Data type aggregate_function has version, but it requires at least one more parameter - name of aggregate function",
			);
		}
	}
	const { name, parameters } = functionOf(nameArgument(rest[0], "aggregate_function"));
	const argumentTypes = typesOf(rest.slice(1));
	let aggregate = getAggregateFunction(name, argumentTypes, parameters);
	if (version !== undefined && aggregate instanceof BoundAggregate) aggregate = aggregate.withVersion?.(version) ?? aggregate;
	return makeStateType(aggregate, argumentTypes, parameters, version);
}

/** Makes `simple_aggregate_function(sum, uint64)`, the type of the first argument under a name of its own. */
export function simpleAggregateFunctionTypeFromName(args: readonly TypeArgument[]): DataType {
	if (args.length === 0) {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			"Data type simple_aggregate_function requires parameters: name of aggregate function and list of data types for arguments",
		);
	}
	const { name, parameters } = functionOf(nameArgument(args[0], "simple_aggregate_function"));
	return simpleAggregateFunctionType(name, typesOf(args.slice(1)), parameters);
}

/** Whether a type holds states of an aggregate function. */
export function isStateType(type: DataType): type is AggregateFunctionType {
	return type instanceof AggregateFunctionType;
}

registerType("aggregate_function", aggregateFunctionTypeFromName);
registerType("simple_aggregate_function", simpleAggregateFunctionTypeFromName);
