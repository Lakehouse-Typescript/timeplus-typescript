import { type Value, VariantValue } from "../columns/index.ts";
import { ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { Settings } from "../common/settings.ts";
import type { LiteralValue } from "../parser/ast.ts";
import { formatSettingsFrom, getSerialization } from "../serialization/index.ts";
import {
	ArrayType,
	type DataType,
	DecimalType,
	getLeastSupertype,
	getLeastSupertypeOrVariant,
	isArray,
	isDateTime64,
	isDecimal,
	isLowCardinality,
	isMap,
	isNullable,
	isTuple,
	isVariant,
	MapType,
	makeType,
	NullableType,
	parseTypeNode,
	TupleType,
	types,
} from "../types/index.ts";
import { convertValue } from "./convert-value.ts";

const onlyNull = new NullableType(types.nothing);

/** The type that a constant has when nothing else is known: the smallest one that holds it. */
export function literalType(literal: LiteralValue, useVariant = false): DataType {
	const supertype = useVariant ? getLeastSupertypeOrVariant : getLeastSupertype;
	switch (literal.type) {
		case "null":
			return onlyNull;
		case "uint64": {
			const { value } = literal;
			return value <= 0xffn ? types.uint8 : value <= 0xffffn ? types.uint16 : value <= 0xffffffffn ? types.uint32 : types.uint64;
		}
		case "int64": {
			const { value } = literal;
			if (value >= -0x80n && value <= 0x7fn) return types.int8;
			if (value >= -0x8000n && value <= 0x7fffn) return types.int16;
			return value >= -0x80000000n && value <= 0x7fffffffn ? types.int32 : types.int64;
		}
		case "array":
			return new ArrayType(supertype(literal.value.map((element) => literalType(element, useVariant))));
		case "tuple":
			if (literal.value.length === 0) throw new DbError("EMPTY_DATA_PASSED", "Cannot infer type of an empty tuple");
			return new TupleType(literal.value.map((element) => literalType(element, useVariant)));
		case "map":
			return new MapType(
				supertype(literal.value.map(([key]) => literalType(key, useVariant))),
				supertype(literal.value.map(([, value]) => literalType(value, useVariant))),
			);
		case "decimal32":
		case "decimal64":
		case "decimal128":
		case "decimal256":
			return DecimalType.widest(literal.type, literal.scale);
		default:
			return types[literal.type];
	}
}

/** The value of a constant in the form that columns of `type` have. Null if it does not fit. */
export function literalToValue(literal: LiteralValue, type: DataType): Value {
	const own = plainValue(literal);
	return own.type === undefined ? convertCollection(literal, type) : convertValue(own.value, own.type, type);
}

function plainValue(literal: LiteralValue): { value: Value; type: DataType | undefined } {
	switch (literal.type) {
		case "null":
			return { value: null, type: onlyNull };
		case "bool":
			return { value: literal.value ? 1 : 0, type: types.bool };
		case "array":
		case "tuple":
		case "map":
			return { value: null, type: undefined };
		default:
			return { value: literal.value, type: "scale" in literal ? DecimalType.widest(literal.type, literal.scale) : types[literal.type] };
	}
}

/** Collections keep the types of their elements until they are converted, so that `[1, 'a']` can become an array of variants. */
function convertCollection(literal: LiteralValue, type: DataType): Value {
	if (isLowCardinality(type) || isNullable(type)) return convertCollection(literal, type.nested);
	if (literal.type === "array" && isArray(type)) return convertElements(literal.value, () => type.nested);
	if (literal.type === "tuple" && isTuple(type)) {
		if (type.elements.length !== literal.value.length) {
			throw new DbError(
				"TYPE_MISMATCH",
				`Bad size of tuple in IN or VALUES section. Expected size: ${type.elements.length}, actual size: ${literal.value.length}`,
			);
		}
		return convertElements(literal.value, (i) => type.elements[i]!);
	}
	if (literal.type === "map" && isMap(type)) {
		const pairs = literal.value.map((pair) => convertElements(pair, (i) => (i === 0 ? type.key : type.value)));
		return pairs.includes(null) ? null : pairs;
	}
	if (isVariant(type)) {
		const own = literalType(literal, true);
		const variant = type.variants.find((variant) => variant.equals(own));
		if (variant) return new VariantValue(variant.name, literalToValue(literal, variant));
	}
	const own = literalType(literal);
	return convertValue(literalToValue(literal, own), own, type);
}

function convertElements(list: readonly LiteralValue[], typeOf: (index: number) => DataType): Value {
	let fits = true;
	const values = list.map((element, i) => {
		const type = typeOf(i);
		const value = literalToValue(element, type);
		if (value === null && !canBeNull(type)) fits = false;
		return value;
	});
	return fits ? values : null;
}

export function canBeNull(type: DataType): boolean {
	return isLowCardinality(type) ? isNullable(type.nested) : type.id === "nullable" || type.id === "variant" || type.id === "dynamic";
}

const textSettings = formatSettingsFrom(new Settings());

function textOf(value: Value, type: DataType): string {
	const output = new ByteWriter();
	getSerialization(type).writeText("escaped", type.columnOf([value]), 0, output, textSettings);
	return output.toString();
}

/** A value as a constant of the syntax tree, as if it had been written there. Undefined if constants cannot have the type. */
export function valueToLiteral(value: Value, type: DataType): LiteralValue | undefined {
	if (value === null) return { type: "null" };
	if (isLowCardinality(type) || isNullable(type)) return valueToLiteral(value, type.nested);
	switch (type.id) {
		case "bool":
			return { type: "bool", value: Boolean(value) };
		case "uint8":
		case "uint16":
		case "uint32":
		case "uint64":
		case "date":
		case "datetime":
			return { type: "uint64", value: BigInt(value as number | bigint) };
		case "int8":
		case "int16":
		case "int32":
		case "int64":
		case "date32":
		case "enum8":
		case "enum16":
		case "interval":
			return { type: "int64", value: BigInt(value as number | bigint) };
		case "uint128":
		case "uint256":
		case "int128":
		case "int256":
			return { type: type.id, value: value as bigint };
		case "float32":
		case "float64":
			return { type: "float64", value: value as number };
		case "string":
		case "fixed_string":
			return { type: "string", value: value as string };
		case "uuid":
		case "ipv4":
			return { type: type.id, value: value as number | bigint, text: textOf(value, type) };
		case "ipv6":
			return { type: type.id, value: value as string, text: textOf(value, type) };
	}
	if (isDecimal(type)) return { type: type.id, value: value as number | bigint, scale: type.scale, text: textOf(value, type) };
	if (isDateTime64(type)) {
		// Its ticks are kept as a decimal.
		const decimal = DecimalType.widest("decimal64", type.scale);
		return { type: "decimal64", value: value as bigint, scale: type.scale, text: textOf(value, decimal) };
	}
	if (isArray(type) || isTuple(type)) {
		const list = (value as Value[]).map((element, i) => valueToLiteral(element, isTuple(type) ? type.elements[i]! : type.nested));
		return list.includes(undefined) ? undefined : { type: isTuple(type) ? "tuple" : "array", value: list as LiteralValue[] };
	}
	if (isMap(type)) {
		const pairs = (value as [Value, Value][]).map((pair) => [valueToLiteral(pair[0], type.key), valueToLiteral(pair[1], type.value)]);
		return pairs.some((pair) => pair.includes(undefined)) ? undefined : { type: "map", value: pairs as [LiteralValue, LiteralValue][] };
	}
	if (value instanceof VariantValue) return valueToLiteral(value.value, makeType(parseTypeNode(value.type)));
	return undefined;
}
