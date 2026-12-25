/** Parameters of aggregate functions, such as those of `quantiles(0.5, 0.9)(x)`: how they are held, read and written. */
import { type Value, VariantValue } from "../columns/index.ts";
import { ByteWriter } from "../common/bytes.ts";
import { DbError, fail } from "../common/errors.ts";
import { Settings } from "../common/settings.ts";
import type { LiteralValue } from "../parser/ast.ts";
import { formatSettingsFrom } from "../serialization/format-settings.ts";
import { getSerialization } from "../serialization/index.ts";
import { ArrayType, type DataType, getLeastSupertype, NullableType, parseType, type TupleType, types } from "../types/index.ts";
import { decimalToNumber } from "./numbers.ts";

function safeInteger(value: bigint): Value {
	return BigInt.asIntN(53, value) === value ? Number(value) : value;
}

/** A literal as a parameter of an aggregate function. Floats without digits after the point keep the mark that they are floats. */
export function literalParameter(literal: LiteralValue): Value {
	switch (literal.type) {
		case "null":
			return null;
		case "array":
			return literal.value.map(literalParameter);
		case "tuple":
			return tupleParameter(literal.value.map(literalParameter));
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
	if (/^(u?int(128|256)|decimal|datetime64|uuid|ipv4|ipv6|tuple)/.test(type.id)) return new VariantValue(type.name, value);
	return typeof value === "bigint" ? safeInteger(value) : value;
}

/** The smallest type for a parameter. */
export function parameterType(value: Value): DataType {
	if (value instanceof VariantValue) return parseType(value.type);
	if (value === null) return new NullableType(types.nothing);
	if (typeof value === "string") return types.string;
	if (typeof value === "boolean") return types.bool;
	if (Array.isArray(value)) return new ArrayType(getLeastSupertype(value.map((element) => parameterType(element as Value))));
	if (typeof value === "number" && !Number.isInteger(value)) return types.float64;
	return (value as number) < 0 ? types.int64 : types.uint64;
}

/** A parameter as a value of its {@link parameterType}. */
export function parameterValue(value: Value): Value {
	if (Array.isArray(value)) return value.map((element) => parameterValue(element as Value));
	if (value instanceof VariantValue) return value.value;
	return isIntegerParameter(value) ? BigInt(value) : value;
}

function tupleParameter(elements: readonly Value[]): VariantValue {
	const names = elements.map((element) => parameterType(element).name);
	return new VariantValue(`tuple(${names.join(", ")})`, elements.map(parameterValue));
}

/** A parameter without the mark of its type. `new VariantValue("float64", 1)` stands for `1.` and not `1`. */
export function plainParameter(value: Value): Value {
	if (!(value instanceof VariantValue)) return value;
	const scale = scaleOfParameter(value);
	return scale === undefined ? value.value : decimalToNumber(value.value as number | bigint, scale);
}

/** The scale of decimals and points in time with parts of seconds; they keep their type in parameters. */
function scaleOfParameter({ type }: VariantValue): number | undefined {
	const scale = /^(?:decimal\(\d+, |datetime64\()(\d+)/.exec(type)?.[1];
	return scale === undefined ? undefined : Number(scale);
}

function decimalText(value: Value, scale: number): string {
	const digits = String(value)
		.replace("-", "")
		.padStart(scale + 1, "0");
	const text = `${digits.slice(0, digits.length - scale)}.${digits.slice(digits.length - scale)}`.replace(/\.?0*$/, "");
	return (value as number | bigint) < 0 ? `-${text}` : text;
}

function textOf({ type: name, value }: VariantValue): string {
	const type = parseType(name);
	const output = new ByteWriter();
	getSerialization(type).writeText("plain", type.columnOf([value]), 0, output, formatSettingsFrom(new Settings()));
	return output.toString();
}

function elementsOf({ type, value }: VariantValue): Value[] {
	const { elements } = parseType(type) as TupleType;
	return (value as Value[]).map((element, i) => valueParameter(element, elements[i]!));
}

function noNumber(value: Value, target: string): never {
	const kind = value === null ? "NULL" : typeof value === "string" ? "String" : Array.isArray(value) ? "Array" : "Object";
	return fail("CANNOT_CONVERT_TYPE", `Cannot convert ${kind} to ${target}`);
}

/** A parameter as a float (`FieldVisitorConvertToNumber<Float64>`). */
export function numberParameter(value: Value | undefined): number {
	const plain = plainParameter(value ?? null);
	return typeof plain === "number" || typeof plain === "bigint" || typeof plain === "boolean" ? Number(plain) : noNumber(plain, "double");
}

/** Whether a parameter is an integer and not a float or something else. */
export function isIntegerParameter(value: Value | undefined): value is number | bigint {
	return typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value));
}

/** A parameter as an unsigned integer with 64 bits (`FieldVisitorConvertToNumber<UInt64>`). Negative integers wrap around. */
export function wordParameter(value: Value | undefined): bigint {
	const plain = plainParameter(value ?? null);
	if (isIntegerParameter(plain) && !(value instanceof VariantValue)) return BigInt.asUintN(64, BigInt(plain));
	if (typeof plain === "boolean") return BigInt(plain);
	if (typeof plain !== "number" && typeof plain !== "bigint") return noNumber(plain, "unsigned long");
	const number = Number(plain);
	if (!Number.isFinite(number)) return fail("CANNOT_CONVERT_TYPE", "Cannot convert infinite value to integer type");
	if (number > 2 ** 64 || number < 0) {
		return fail("CANNOT_CONVERT_TYPE", "Cannot convert out of range floating point value to integer type");
	}
	return BigInt.asUintN(64, BigInt(Math.trunc(number)));
}

/** The same as a number, which is rounded where it is above 2^53. */
export const unsignedParameter = (value: Value | undefined): number => Number(wordParameter(value));

/** The text of a parameter in the name of a type. */
export function parameterText(value: Value): string {
	if (value instanceof VariantValue) {
		const scale = scaleOfParameter(value);
		if (scale !== undefined) return `'${decimalText(value.value, scale)}'`;
		if (/^(uuid|ipv4|ipv6)$/.test(value.type)) return `'${textOf(value)}'`;
		if (value.type.startsWith("tuple")) return `(${elementsOf(value).map(parameterText).join(", ")})`;
		return /^float/.test(value.type) && Number.isInteger(value.value) ? `${value.value}.` : parameterText(value.value);
	}
	if (value === null) return "NULL";
	if (typeof value === "string") {
		const escapes: Record<string, string> = {
			"\\": "\\\\",
			"'": "\\'",
			"\n": "\\n",
			"\t": "\\t",
			"\r": "\\r",
			"\0": "\\0",
			"\b": "\\b",
			"\f": "\\f",
		};
		return `'${value.replace(/[\\'\n\t\r\0\b\f]/g, (char) => escapes[char]!)}'`;
	}
	if (Array.isArray(value)) return `[${value.map((element) => parameterText(element as Value)).join(", ")}]`;
	return String(value);
}

/** The kind of a parameter as messages call it. */
export function parameterKind(value: Value): string {
	if (value instanceof VariantValue) {
		const digits = /^decimal\((\d+)/.exec(value.type)?.[1];
		if (digits) return `decimal${[32, 64, 128].find((_, i) => Number(digits) <= [9, 18, 38][i]!) ?? 256}`;
		return value.type.startsWith("datetime64") ? "decimal64" : value.type;
	}
	if (value === null) return "null";
	if (typeof value === "string") return "string";
	if (typeof value === "boolean") return "bool";
	if (Array.isArray(value)) return "array";
	if (typeof value === "number" && !Number.isInteger(value)) return "float64";
	return (value as number | bigint) < 0 ? "int64" : "uint64";
}

/** Fails because a parameter has another kind than the one that is wanted. */
export function badGet(value: Value, wanted: string): never {
	throw new DbError("BAD_GET", `Bad get: has ${parameterKind(value)}, requested ${wanted}`);
}

/** A parameter that has to be an integer that is not negative (`safeGet<UInt64>`). */
export function getUnsigned(value: Value): bigint {
	return isIntegerParameter(value) && value >= 0 ? BigInt(value) : badGet(value, "UInt64");
}

/** A parameter that has to be an integer; those from 2^63 on wrap around. */
export function getSigned(value: Value): bigint {
	return isIntegerParameter(value) ? BigInt.asIntN(64, BigInt(value)) : badGet(value, "UInt64");
}

/** A parameter that has to be a string (`safeGet<String>`). */
export function getString(value: Value): string {
	return typeof value === "string" ? value : badGet(value, "String");
}

/** A parameter that has to be a float (`safeGet<Float64>`), and not an integer. */
export function getFloat(value: Value): number {
	const plain = plainParameter(value);
	return typeof plain === "number" && parameterKind(value) === "float64" ? plain : badGet(value, "Float64");
}

/** A parameter that has to be an array. */
export function getArray(value: Value): readonly Value[] {
	return Array.isArray(value) ? (value as readonly Value[]) : badGet(value, "Array");
}

/** Quoted names, and the types that differ in name only: digits of decimals, time zones, bool. */
const nameParts = /'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|decimal\(\d+, (\d+)\)|(datetime(?:64\(\d)?)(?:, |\()'[^']*'\)|\bbool\b/g;

/** Is the same for types whose values are kept in the same way. */
export function argumentsKey(types: readonly DataType[]): string {
	const names = types.map((type) => type.baseName).join(", ");
	return names.replace(nameParts, (part, scale?: string, time?: string) => {
		if (scale) return `${parseType(part).id}(${scale})`;
		if (time) return time === "datetime" ? time : `${time})`;
		return part === "bool" ? "uint8" : part;
	});
}
