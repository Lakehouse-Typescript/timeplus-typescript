import type { ByteString } from "../common/bstr.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { LiteralValue } from "../parser/ast.ts";
import {
	ArrayType,
	type DataType,
	DateTime64Type,
	DateTimeType,
	DecimalType,
	DynamicType,
	EnumType,
	FixedStringType,
	IntervalType,
	intervalUnits,
	JsonType,
	LowCardinalityType,
	MapType,
	makeType,
	NullableType,
	parseType,
	parseTypeNode,
	quoteName,
	TupleType,
	type TypeArgument,
	type TypeNode,
	VariantType,
} from "../types/index.ts";

/** Numbers of types that have no parameters. */
const simpleTypes: Readonly<Record<string, number>> = {
	nothing: 0x00,
	uint8: 0x01,
	uint16: 0x02,
	uint32: 0x03,
	uint64: 0x04,
	uint128: 0x05,
	uint256: 0x06,
	int8: 0x07,
	int16: 0x08,
	int32: 0x09,
	int64: 0x0a,
	int128: 0x0b,
	int256: 0x0c,
	float32: 0x0d,
	float64: 0x0e,
	date: 0x0f,
	date32: 0x10,
	string: 0x15,
	uuid: 0x1d,
	set: 0x21,
	ipv4: 0x28,
	ipv6: 0x29,
	bool: 0x2d,
};
const simpleNames = new Map(Object.entries(simpleTypes).map(([name, code]) => [code, name]));

const decimalCodes: Readonly<Record<string, number>> = { i32: 0x19, i64: 0x1a, i128: 0x1b, i256: 0x1c };

/** A type that has a name of its own, which is all that is written of it. */
const customCode = 0x2c;

const aggregateCode = 0x25;
const simpleAggregateCode = 0x2e;
const jsonCode = 0x30;

/** Numbers of the kinds of values that parameters of aggregate functions can have. */
const field = {
	null: 0x00,
	uint64: 0x01,
	int64: 0x02,
	float64: 0x07,
	string: 0x0c,
	array: 0x0d,
	tuple: 0x0e,
	bool: 0x13,
} as const;

function encodeInteger(value: bigint, output: ByteWriter): void {
	if (value >= 0n) {
		output.u8(field.uint64);
		output.varUInt(value);
	} else {
		output.u8(field.int64);
		output.varUInt(BigInt.asUintN(64, (value << 1n) ^ (value >> 63n)));
	}
}

function encodeFloat(value: number, output: ByteWriter): void {
	output.u8(field.float64);
	output.f64(value);
}

function encodeString(value: ByteString, output: ByteWriter): void {
	output.u8(field.string);
	output.string(value);
}

function encodeBool(value: boolean, output: ByteWriter): void {
	output.u8(field.bool);
	output.u8(value ? 1 : 0);
}

function encodeLiteral(literal: LiteralValue, output: ByteWriter): void {
	if (literal.type === "null") {
		output.u8(field.null);
		return;
	}
	const { type, value } = literal;
	if (type === "array" || type === "tuple") {
		output.u8(field[type]);
		output.varUInt(value.length);
		for (const element of value) encodeLiteral(element, output);
	} else if (type === "float64") encodeFloat(value, output);
	else if (type === "bool") encodeBool(value, output);
	else if (type === "string") encodeString(value, output);
	else if (typeof value === "bigint" || typeof value === "number") encodeInteger(BigInt(value), output);
	else throw new DbError("UNSUPPORTED_METHOD", `Binary encoding of a value of type ${type} is not supported`);
}

function encodeParameter(arg: TypeArgument, output: ByteWriter): void {
	if (arg.kind === "number") {
		if (/^[+-]?\d+$/.test(arg.text)) encodeInteger(BigInt(arg.text), output);
		else encodeFloat(Number(arg.text), output);
	} else if (arg.kind === "string") encodeString(arg.value, output);
	else if (arg.kind === "array") {
		output.u8(field.array);
		output.varUInt(arg.elements.length);
		for (const element of arg.elements) encodeParameter(element, output);
	} else if (arg.kind === "expression" && arg.expression.kind === "literal") encodeLiteral(arg.expression.value, output);
	else if (arg.kind === "type" && /^null$/i.test(arg.type.name)) output.u8(field.null);
	else if (arg.kind === "type") encodeBool(/^true$/i.test(arg.type.name), output);
}

/** Reads a parameter as the text that it has in a query. */
function decodeParameter(input: ByteReader): string {
	const list = (): string => Array.from({ length: input.varUInt() }, () => decodeParameter(input)).join(", ");
	const code = input.u8();
	switch (code) {
		case field.null:
			return "NULL";
		case field.uint64:
			return String(input.varUInt64());
		case field.int64: {
			const value = input.varUInt64();
			return String((value >> 1n) ^ -(value & 1n));
		}
		case field.float64: {
			const text = String(input.f64());
			return /^-?\d+$/.test(text) ? `${text}.` : text;
		}
		case field.string:
			return quoteName(input.string());
		case field.array:
			return `[${list()}]`;
		case field.tuple:
			return `(${list()})`;
		case field.bool:
			return input.u8() ? "true" : "false";
	}
	throw new DbError("INCORRECT_DATA", `Unknown Field type: 0x${code.toString(16).padStart(2, "0")}`);
}

/** Writes `aggregate_function(…)` or `simple_aggregate_function(…)`, which are known by their names here. */
function encodeAggregateType(type: DataType, output: ByteWriter): void {
	let args = parseTypeNode(type.name).args ?? [];
	if (type.id === "aggregate_function") {
		const version = args[0]?.kind === "number" ? args[0].value : 0;
		if (args[0]?.kind === "number") args = args.slice(1);
		output.u8(aggregateCode);
		output.varUInt(version);
	} else output.u8(simpleAggregateCode);
	const [first, ...types] = args;
	let name = "";
	let parameters: readonly TypeArgument[] = [];
	if (first?.kind === "type") {
		name = first.type.name;
		parameters = first.type.args ?? [];
	} else if (first?.kind === "expression" && first.expression.kind === "function") {
		name = first.expression.name;
		parameters = first.expression.args.map((expression) => ({ kind: "expression", expression }));
	}
	output.string(name);
	output.varUInt(parameters.length);
	for (const parameter of parameters) encodeParameter(parameter, output);
	output.varUInt(types.length);
	for (const arg of types) encodeDataType(makeType((arg as { type: TypeNode }).type), output);
}

function decodeAggregateType(input: ByteReader, isSimple: boolean): DataType {
	const version = isSimple ? 0 : input.varUInt();
	const name = input.string();
	const parameters = Array.from({ length: input.varUInt() }, () => decodeParameter(input));
	const types = Array.from({ length: input.varUInt() }, () => decodeDataType(input).name);
	const call = parameters.length > 0 ? `${name}(${parameters.join(", ")})` : name;
	const parts = [...(version > 0 ? [String(version)] : []), call, ...types];
	return parseType(`${isSimple ? "simple_" : ""}aggregate_function(${parts.join(", ")})`);
}

/** Writes a type in the short form that `dynamic` columns use. */
export function encodeDataType(type: DataType, output: ByteWriter): void {
	const simple = simpleTypes[type.id];
	if (type.id === "aggregate_function" || type.name.startsWith("simple_aggregate_function(")) encodeAggregateType(type, output);
	else if (type.name !== type.baseName) {
		output.u8(customCode);
		output.string(type.name);
	} else if (simple !== undefined) output.u8(simple);
	else if (type instanceof DateTimeType) {
		output.u8(type.explicitTimeZone ? 0x12 : 0x11);
		if (type.explicitTimeZone) output.string(type.timeZone);
	} else if (type instanceof DateTime64Type) {
		output.u8(type.explicitTimeZone ? 0x14 : 0x13);
		output.u8(type.scale);
		if (type.explicitTimeZone) output.string(type.timeZone);
	} else if (type instanceof FixedStringType) {
		output.u8(0x16);
		output.varUInt(type.width);
	} else if (type instanceof EnumType) {
		const isSmall = type.id === "enum8";
		output.u8(isSmall ? 0x17 : 0x18);
		output.varUInt(type.values.length);
		for (const [name, value] of type.values) {
			output.string(name);
			if (isSmall) output.u8(value);
			else output.u16(value);
		}
	} else if (type instanceof DecimalType) {
		output.u8(decimalCodes[type.kind]!);
		output.u8(type.precision);
		output.u8(type.scale);
	} else if (type instanceof ArrayType) {
		output.u8(0x1e);
		encodeDataType(type.nested, output);
	} else if (type instanceof TupleType) {
		output.u8(type.hasNames ? 0x20 : 0x1f);
		output.varUInt(type.elements.length);
		type.elements.forEach((element, i) => {
			if (type.hasNames) output.string(type.names[i]!);
			encodeDataType(element, output);
		});
	} else if (type instanceof IntervalType) {
		output.u8(0x22);
		output.u8(intervalUnits.indexOf(type.unit));
	} else if (type instanceof NullableType) {
		output.u8(0x23);
		encodeDataType(type.nested, output);
	} else if (type instanceof LowCardinalityType) {
		output.u8(0x26);
		encodeDataType(type.nested, output);
	} else if (type instanceof MapType) {
		output.u8(0x27);
		encodeDataType(type.key, output);
		encodeDataType(type.value, output);
	} else if (type instanceof VariantType) {
		output.u8(0x2a);
		output.varUInt(type.variants.length);
		for (const variant of type.variants) encodeDataType(variant, output);
	} else if (type instanceof DynamicType) {
		output.u8(0x2b);
		output.u8(type.maxTypes);
	} else if (type instanceof JsonType) {
		output.u8(jsonCode);
		output.u8(0); // the version of this form
		output.varUInt(type.maxPaths);
		output.u8(type.maxTypes);
		output.varUInt(type.typedPaths.size);
		for (const [path, inner] of type.typedPaths) {
			output.string(path);
			encodeDataType(inner, output);
		}
		for (const list of [type.skipPaths, type.skipPatterns]) {
			output.varUInt(list.length);
			for (const text of list) output.string(text);
		}
	} else throw new DbError("UNSUPPORTED_METHOD", `Binary encoding of type ${type.name} is not supported`);
}

/** Reads what {@link encodeDataType} wrote. */
export function decodeDataType(input: ByteReader): DataType {
	const code = input.u8();
	const list = (): DataType[] => Array.from({ length: input.varUInt() }, () => decodeDataType(input));
	const simple = simpleNames.get(code);
	if (simple !== undefined) return parseType(simple);
	switch (code) {
		case 0x11:
			return new DateTimeType();
		case 0x12:
			return new DateTimeType(input.string());
		case 0x13:
			return new DateTime64Type(input.u8());
		case 0x14: {
			const scale = input.u8();
			return new DateTime64Type(scale, input.string());
		}
		case 0x16:
			return new FixedStringType(input.varUInt());
		case 0x17:
		case 0x18: {
			const isSmall = code === 0x17;
			const values = Array.from({ length: input.varUInt() }, (): [string, number] => {
				const name = input.string();
				return [name, isSmall ? (input.u8() << 24) >> 24 : (input.u16() << 16) >> 16];
			});
			return new EnumType(isSmall ? "enum8" : "enum16", values);
		}
		case 0x19:
		case 0x1a:
		case 0x1b:
		case 0x1c: {
			const precision = input.u8();
			return new DecimalType(precision, input.u8());
		}
		case 0x1e:
			return new ArrayType(decodeDataType(input));
		case 0x1f:
			return new TupleType(list());
		case 0x20:
		case 0x2f: {
			const names: string[] = [];
			const elements: DataType[] = [];
			for (let left = input.varUInt(); left > 0; left--) {
				names.push(input.string());
				elements.push(decodeDataType(input));
			}
			const tuple = new TupleType(elements, names);
			return code === 0x20 ? tuple : new ArrayType(tuple);
		}
		case 0x22:
			return new IntervalType(intervalUnits[input.u8()]!);
		case 0x23:
			return new NullableType(decodeDataType(input));
		case 0x26:
			return new LowCardinalityType(decodeDataType(input));
		case 0x27: {
			const key = decodeDataType(input);
			return new MapType(key, decodeDataType(input));
		}
		case 0x2a:
			return new VariantType(list());
		case 0x2b:
			return new DynamicType(input.u8());
		case customCode:
			return parseType(input.string());
		case aggregateCode:
		case simpleAggregateCode:
			return decodeAggregateType(input, code === simpleAggregateCode);
		case jsonCode: {
			if (input.u8() > 0) throw new DbError("INCORRECT_DATA", "Unexpected version of JSON type binary encoding");
			const maxPaths = input.varUInt();
			const maxTypes = input.u8();
			const typedPaths = Array.from({ length: input.varUInt() }, (): [ByteString, DataType] => [input.string(), decodeDataType(input)]);
			const skipPaths = Array.from({ length: input.varUInt() }, () => input.string());
			const skipPatterns = Array.from({ length: input.varUInt() }, () => input.string());
			return new JsonType({ typedPaths, skipPaths, skipPatterns, maxPaths, maxTypes });
		}
	}
	throw new DbError("INCORRECT_DATA", `Unknown type code: 0x${code.toString(16).padStart(2, "0")}`);
}
