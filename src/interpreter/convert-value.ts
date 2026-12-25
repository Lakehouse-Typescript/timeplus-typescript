import { type Value, VariantValue } from "../columns/index.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { stringToBytes } from "../common/bstr.ts";
import { epochIndex, TimeZone } from "../common/calendar.ts";
import { DbError } from "../common/errors.ts";
import { Settings } from "../common/settings.ts";
import { formatLiteral } from "../parser/index.ts";
import { formatSettingsFrom } from "../serialization/format-settings.ts";
import { getSerialization } from "../serialization/index.ts";
import {
	type DataType,
	DecimalType,
	isArray,
	isDateTime,
	isDateTime64,
	isDecimal,
	isEnum,
	isFloat,
	isInteger,
	isLowCardinality,
	isMap,
	isNullable,
	isTuple,
	isVariant,
	type IntegerType,
	makeType,
	parseTypeNode,
	types,
	type VariantType,
} from "../types/index.ts";
import { valueToLiteral } from "./literal.ts";

/** What a value is apart from its type, as constants in the syntax tree know it. */
type ValueKind =
	"null" | "bool" | "integer" | "float" | "decimal" | "string" | "uuid" | "ipv4" | "ipv6" | "array" | "tuple" | "map" | "json" | "state";

function kindOf(type: DataType): ValueKind {
	if (isInteger(type)) return "integer";
	switch (type.id) {
		case "bool":
		case "uuid":
		case "ipv4":
		case "ipv6":
		case "array":
		case "tuple":
		case "map":
		case "json":
			return type.id;
		case "date":
		case "date32":
		case "datetime":
		case "enum8":
		case "enum16":
		case "interval":
			return "integer";
		case "float32":
		case "float64":
			return "float";
		case "datetime64":
			return "decimal";
		case "string":
		case "fixed_string":
			return "string";
		case "aggregate_function":
			return "state";
	}
	return isDecimal(type) ? "decimal" : "null";
}

const kindNames: Record<ValueKind, string> = {
	null: "Null",
	bool: "Bool",
	integer: "Int64",
	float: "Float64",
	decimal: "Decimal64",
	string: "String",
	uuid: "UUID",
	ipv4: "IPv4",
	ipv6: "IPv6",
	array: "Array",
	tuple: "Tuple",
	map: "Map",
	json: "Object",
	state: "AggregateFunctionState",
};

/** Name of the kind of a value, as error messages have it. */
export function valueKindName(value: Value, type: DataType): string {
	if (value === null) return "Null";
	if (isNullable(type) || isLowCardinality(type)) return valueKindName(value, type.nested);
	const kind = kindOf(type);
	if (kind === "integer") {
		const unsigned = type.id.startsWith("uint") || type.id === "date" || type.id === "datetime";
		const { bits = 64 } = type as Partial<IntegerType>;
		return `${unsigned ? "UInt" : "Int"}${Math.max(64, bits)}`;
	}
	if (isDecimal(type)) return `D${type.id.slice(1)}`;
	return kindNames[kind];
}

function mismatch(value: Value, from: DataType, to: DataType): never {
	throw new DbError("TYPE_MISMATCH", `Type mismatch in IN or VALUES section. Expected: ${to.name}. Got: ${valueKindName(value, from)}`);
}

/** The number as an integer of the type, or null if the type cannot hold just this number. */
function toInteger(value: number | bigint, bits: number, signed: boolean): Value {
	if (typeof value === "number") {
		if (!Number.isInteger(value)) return null;
		value = BigInt(value);
	}
	const fits = signed ? value >= -(1n << BigInt(bits - 1)) && value < 1n << BigInt(bits - 1) : value >= 0n && value < 1n << BigInt(bits);
	if (!fits) return null;
	return bits < 64 ? Number(value) : value;
}

function toFloat(value: number | bigint, single: boolean): Value {
	const number = Number(value);
	if (typeof value === "bigint" && BigInt(number) !== value) return null;
	if (!single || Number.isNaN(number)) return number;
	return Math.fround(number) === number ? number : null;
}

const tooBig = (type: DataType): DbError => new DbError("ARGUMENT_OUT_OF_BOUND", `Number is too big to place in ${type.name}`);

function toDecimal(value: Value, from: DataType, to: DecimalType): Value {
	let scaled: bigint;
	const kind = kindOf(from);
	if (kind === "integer") {
		const whole = BigInt(value as number | bigint);
		if ((whole < 0n ? -whole : whole) >= 10n ** BigInt(to.precision - to.scale)) throw tooBig(to);
		scaled = whole * 10n ** BigInt(to.scale);
	} else if (kind === "float") {
		const number = value as number;
		if (!Number.isFinite(number) || Math.abs(number) >= 10 ** (to.precision - to.scale)) throw tooBig(to);
		scaled = BigInt(Math.trunc(number * 10 ** to.scale));
	} else if (isDecimal(from) && from.id !== "decimal256") {
		const shift = to.scale - from.scale;
		const whole = BigInt(value as number | bigint);
		scaled = shift >= 0 ? whole * 10n ** BigInt(shift) : whole / 10n ** BigInt(-shift);
		const limit = 1n << BigInt({ decimal32: 31, decimal64: 63, decimal128: 127, decimal256: 255 }[to.id]);
		if (scaled >= limit || scaled < -limit) throw new DbError("DECIMAL_OVERFLOW", `${to.name} convert overflow`);
	} else return mismatch(value, from, to);
	return to.id === "decimal32" ? Number(scaled) : scaled;
}

/** Text is read as generously as possible, also dates that have the month in front of the day. */
const textSettings = formatSettingsFrom(
	new Settings([
		["date_time_input_format", "best_effort_us"],
		["precise_float_parsing", "1"],
	]),
);

/** Reads a value of a type from all of a text. */
export function parseValue(text: string, type: DataType): Value {
	const builder = type.builder(1);
	getSerialization(type).readText("plain", new ByteReader(stringToBytes(text)), builder, textSettings);
	return builder.finish().get(0);
}

/** Numbers are read in the widest type first, so that one that is too large does not wrap around. */
function widest(type: DataType): DataType {
	if (isInteger(type)) return type.bits < 64 ? (type.signed ? types.int64 : types.uint64) : type;
	if (isFloat(type)) return types.float64;
	return isDecimal(type) ? DecimalType.widest(type.id, type.scale) : type;
}

function fromText(text: string, to: DataType, from: DataType, typed: boolean): Value {
	const wide = widest(to);
	let value: Value;
	try {
		value = parseValue(text, wide);
	} catch (error) {
		if (!(error instanceof DbError)) throw error;
		if (error.codeName === "UNEXPECTED_DATA_AFTER_PARSED_VALUE" || error.codeName === "CANNOT_PARSE_DATETIME") {
			throw new DbError("TYPE_MISMATCH", `Cannot convert string ${text} to type ${to.name}`);
		}
		throw error.addMessage(`while converting '${text}' to ${to.name}`);
	}
	return wide === to ? value : convertValue(value, wide, to, typed && wide.equals(from));
}

/** Text of a value as `toString(Field)` has it: strings in quotes, floats with a point. */
export function valueToText(value: Value, type: DataType): string {
	const literal = valueToLiteral(value, type);
	if (literal) return formatLiteral(literal);
	const output = new ByteWriter();
	getSerialization(type).writeText("quoted", type.columnOf([value]), 0, output, textSettings);
	return output.toString();
}

function convertElements(values: readonly Value[], from: (i: number) => DataType, to: (i: number) => DataType): Value[] | null {
	let fits = true;
	const result = values.map((value, i) => {
		const converted = convertValue(value, from(i), to(i));
		if (converted === null && !isNullable(to(i))) fits = false;
		return converted;
	});
	return fits ? result : null;
}

function toVariant(value: Value, from: DataType, to: VariantType): VariantValue | undefined {
	const kind = kindOf(from);
	const variant = to.variants.find((variant) => variant.equals(from)) ?? to.variants.find((variant) => kindOf(variant) === kind);
	return variant && new VariantValue(variant.name, convertValue(value, from, variant));
}

/**
 * Turns a value into one of another type, for `IN` lists, `VALUES`, constants in indexes and the like. The result is null if the
 * type cannot hold just this value, for example -1 as `uint8`. `typed` is for places where the types are known, and not just whether the value is
 * a number, a string and so on: then a date becomes the start of the day as a `datetime`.
 */
export function convertValue(value: Value, from: DataType, to: DataType, typed = false): Value {
	if (value === null) return null;
	if (isLowCardinality(from) || isNullable(from)) return convertValue(value, from.nested, to, typed);
	if (isLowCardinality(to)) return convertValue(value, from, to.nested, typed);
	if (isNullable(to)) return to.onlyNull ? null : convertValue(value, from, to.nested, typed);
	if (from.equals(to)) return value;
	if (value instanceof VariantValue) {
		if (isVariant(to) || to.id === "dynamic") return value;
		return convertValue(value.value, makeType(parseTypeNode(value.type)), to);
	}

	const kind = kindOf(from);
	if (typed && isDateTime(from) && (to.id === "date" || to.id === "date32")) {
		return TimeZone.get(from.timeZone).dayAt(value as number) - epochIndex;
	}
	if (typed && isDateTime(to) && (from.id === "date" || from.id === "date32")) {
		return TimeZone.get(to.timeZone).toUtc(value as number, 0);
	}

	const isNumeric = kind === "integer" || kind === "float" || kind === "bool";
	if (isInteger(to) || to.id === "bool") {
		const { bits, signed } = isInteger(to) ? to : types.uint8;
		if (isNumeric) return toInteger(value as number | bigint, bits, signed);
	} else if (isFloat(to)) {
		if (isNumeric) return toFloat(value as number | bigint, to.id === "float32");
	} else if (isDecimal(to)) {
		if (kind !== "string") return toDecimal(value, from, to);
	} else if (isEnum(to)) {
		if (kind === "integer") {
			const number = Number(value);
			to.nameOf(number);
			return number;
		}
	} else if (to.id === "date" || to.id === "datetime" || to.id === "date32") {
		const signed = !(from.id.startsWith("uint") || from.id === "date" || from.id === "datetime");
		if (kind === "integer" && signed === (to.id === "date32")) return Number(value);
	} else if (isDateTime64(to)) {
		if (isDateTime64(from) || from.id === "decimal64") return value;
		if (kind === "integer") return BigInt(value as number | bigint) * 10n ** BigInt(to.scale);
	} else if (to.id === "ipv4") {
		if (kind === "integer") return toInteger(value as number | bigint, 32, false);
	} else if (to.id === "ipv6") {
		if (typed && from.id === "fixed_string" && (value as string).length === 16) return value;
	} else if (to.id === "string" || to.id === "fixed_string") {
		if (kind !== "string") return valueToText(value, from);
		return to.id === "fixed_string" ? (value as string).padEnd((to as unknown as { width: number }).width, "\0") : value;
	} else if (isArray(to)) {
		if (isArray(from)) {
			return convertElements(
				value as Value[],
				() => from.nested,
				() => to.nested,
			);
		}
	} else if (isTuple(to)) {
		if (isTuple(from)) {
			if (from.elements.length !== to.elements.length) {
				throw new DbError(
					"TYPE_MISMATCH",
					`Bad size of tuple in IN or VALUES section. Expected size: ${to.elements.length}, actual size: ${from.elements.length}`,
				);
			}
			return convertElements(
				value as Value[],
				(i) => from.elements[i]!,
				(i) => to.elements[i]!,
			);
		}
	} else if (isMap(to)) {
		if (isMap(from)) {
			const pairs = (value as Value[][]).map((pair) =>
				convertElements(
					pair,
					(i) => (i === 0 ? from.key : from.value),
					(i) => (i === 0 ? to.key : to.value),
				),
			);
			return pairs.includes(null) ? null : pairs;
		}
	} else if (to.id === "aggregate_function") {
		throw new DbError("TYPE_MISMATCH", `Cannot convert ${from.name} to ${to.name}`);
	} else if (isVariant(to)) {
		const converted = toVariant(value, from, to);
		if (converted) return converted;
	} else if (to.id === "dynamic") return new VariantValue(from.name, value);

	return kind === "string" ? fromText(value as string, to, from, typed) : mismatch(value, from, to);
}

/** Like {@link convertValue}, but throws if the value does not fit. */
export function convertValueOrThrow(value: Value, from: DataType, to: DataType, typed = false): Value {
	const converted = convertValue(value, from, to, typed);
	if (converted !== null || isNullable(to) || to.id === "variant" || to.id === "dynamic") return converted;
	if (value === null) throw new DbError("TYPE_MISMATCH", `Cannot convert NULL to ${to.name}`);
	throw new DbError(
		"ARGUMENT_OUT_OF_BOUND",
		`Cannot convert value '${valueToText(value, from)}'${typed ? ` from ${from.name}` : ""}: it cannot be represented as ${to.name}`,
	);
}
