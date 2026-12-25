import { type Column, ColumnConst, ColumnLowCardinality, ColumnNullable } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import type { CastMode } from "../../interpreter/cast.ts";
import { type FormatSettings, formatSettingsFrom } from "../../serialization/index.ts";
import {
	type DataType,
	type DecimalType,
	type EnumType,
	type FixedStringType,
	isDateTime64,
	isDecimal,
	isEnum,
	isFloat,
	isInteger,
	isLowCardinality,
	isNullable,
	isStringOrFixedString,
	isVariant,
	makeNullable,
	removeNullable,
} from "../../types/index.ts";
import type { FunctionContext } from "../function.ts";
import { arrayConversion, mapConversion, tupleConversion } from "./convert-nested.ts";
import { clearRows, convertNumbersExactly, type Kind, toBools } from "./convert-numbers.ts";
import { asNullable, convertSimple } from "./convert-simple.ts";
import { type DateParsing, namesToEnum, parseTexts, parseWholeTexts, textToFixed, toFixedStrings, valuesToText } from "./convert-text.ts";
import { columnToDynamic, columnToVariant, variantToColumn, variantToVariant } from "./convert-variants.ts";
import { textsToIpv4, textsToIpv6 } from "./ip-text.ts";

/**
 * Changes a column of one type into one of another type. `nulls` marks the rows of the source that are null; what they become does not
 * matter. The result may be nullable even if the target is not, which means that some values could not be converted.
 */
export type Conversion = (column: Column, rows: number, nulls?: Uint8Array) => Column;

const isDynamic = (type: DataType) => type.id === "dynamic";
const identity: Conversion = (column) => column;

/** True if `NULL` is the only value of the type. */
export const isOnlyNull = (type: DataType): boolean => isNullable(type) && type.nested.id === "nothing";

function hasNulls(nulls: Uint8Array): boolean {
	return nulls.includes(1);
}

/** Marks more rows of a column as null. */
function addNulls(column: Column, nulls: Uint8Array | undefined, rows: number): Column {
	if (!nulls) return asNullable(column, rows);
	if (!(column instanceof ColumnNullable)) return new ColumnNullable(column, nulls);
	return new ColumnNullable(
		column.nested,
		column.nulls.map((isNull, row) => isNull | nulls[row]!),
	);
}

/** The same values, with a dictionary that can hold nulls or not. */
function changeNullable(column: Column, isNullable: boolean, rows: number): Column {
	const { dictionary, indexes } = column as ColumnLowCardinality;
	if (isNullable) return new ColumnLowCardinality(asNullable(dictionary, dictionary.size), indexes);
	if (!(dictionary instanceof ColumnNullable)) return column;
	for (let row = 0; row < rows; row++) if (column.isNullAt(row)) throw nullError();
	return new ColumnLowCardinality(dictionary.nested, indexes);
}

/** Converts what is not null. */
export function convertValues({ nested, nulls }: ColumnNullable, rows: number, convert: Conversion): Column {
	try {
		return addNulls(convert(nested, rows, nulls), nulls, rows);
	} catch (error) {
		// What stands behind a null must not fail.
		if (!(error instanceof DbError) || !hasNulls(nulls)) throw error;
		return addNulls(convert(clearRows(nested, nulls), rows, nulls), nulls, rows);
	}
}

/** What the types of an enum have in common must have the same numbers. */
function checkEnums(from: EnumType, to: EnumType): void {
	const names = from.values.map(([name]) => name).sort();
	for (const name of names) {
		const before = from.find(name);
		const after = to.find(name);
		if (after !== undefined && before !== after) {
			throw new DbError("CANNOT_CONVERT_TYPE", `Enum conversion changes value for element '${name}' from ${before} to ${after}`);
		}
	}
}

const cppNames: Record<string, string> = { bool: "UInt8" };
/** The name that some messages have for a type of numbers, such as `UInt8`. */
const cppName = (type: DataType) =>
	cppNames[type.id] ?? type.id.replace(/^u?[a-z]/, (start) => start.toUpperCase()).replace("Uint", "UInt");

type JsonConversion = (from: DataType, to: DataType, cast: Converter) => Conversion | undefined;
let jsonConversion: JsonConversion | undefined;

/** Sets what converts from and to `json`; it returns nothing for types that this file takes care of. */
export function setJsonConversion(conversion: JsonConversion): void {
	jsonConversion = conversion;
}

/** Plans conversions between types. Planning fails for types that have no conversion at all. */
export class Converter {
	readonly mode: CastMode;
	readonly context: FunctionContext;
	/** For errors. */
	readonly functionName: string;
	#format: FormatSettings | undefined;

	constructor(mode: CastMode, context: FunctionContext, functionName = "cast") {
		this.mode = mode;
		this.context = context;
		this.functionName = functionName;
	}

	/** Settings for reading arrays and other types with parts. */
	get format(): FormatSettings {
		this.#format ??= formatSettingsFrom(this.context.settings);
		return this.#format;
	}

	get orNull(): boolean {
		return this.mode === "accurate_or_null";
	}

	/** What a type that has no conversion gives: nulls, or an error. */
	notSupported(from: DataType, to: DataType): Conversion {
		if (this.orNull) return (_, rows) => ColumnNullable.allNull(to.createColumn(), rows);
		throw new DbError("CANNOT_CONVERT_TYPE", `Conversion from ${from.name} to ${to.name} is not supported`);
	}

	/** The conversion of any type into any other one. Constants stay constant. */
	plan(from: DataType, to: DataType): Conversion {
		const convert = this.#any(from, to);
		return (column, rows, nulls) =>
			column instanceof ColumnConst ? new ColumnConst(convert(column.data, 1, nulls).full(), rows) : convert(column, rows, nulls);
	}

	#any(from: DataType, to: DataType): Conversion {
		if (isDynamic(from) || isDynamic(to)) return this.#dynamic(from, to);
		if (isVariant(to)) return isVariant(from) ? variantToVariant(from, to) : columnToVariant(from, to, this);
		if (isVariant(from)) return variantToColumn(from, to, this);
		const plainFrom = isLowCardinality(from) ? from.nested : from;
		const plainTo = isLowCardinality(to) ? to.nested : to;
		if (isOnlyNull(from)) {
			if (isNullable(plainTo)) return (_, rows) => to.defaults(rows);
			if (this.orNull) return (_, rows) => ColumnNullable.allNull(to.createColumn(), rows);
			throw new DbError("CANNOT_CONVERT_TYPE", "Cannot convert NULL to a non-nullable type");
		}
		const convert = this.#nullable(plainFrom, plainTo);
		if (!isLowCardinality(from))
			return isLowCardinality(to) ? (column, rows) => ColumnLowCardinality.encode(convert(column, rows)) : convert;
		if (!isLowCardinality(to)) return (column, rows) => convert((column as ColumnLowCardinality).decode(), rows);
		if (removeNullable(plainFrom).equals(removeNullable(plainTo)))
			return (column, rows) => changeNullable(column, isNullable(plainTo), rows);
		return (column, rows) => ColumnLowCardinality.encode(convert((column as ColumnLowCardinality).decode(), rows));
	}

	#nullable(from: DataType, to: DataType): Conversion {
		const convert = this.#plain(removeNullable(from), removeNullable(to), isNullable(to));
		if (!isNullable(from)) return isNullable(to) ? (column, rows) => addNulls(convert(column, rows), undefined, rows) : convert;
		if (!isNullable(to)) {
			return (column, rows) => {
				const { nested, nulls } = column as ColumnNullable;
				if (hasNulls(nulls)) throw nullError();
				return convert(nested, rows);
			};
		}
		return (column, rows) => convertValues(column as ColumnNullable, rows, convert);
	}

	#dynamic(from: DataType, to: DataType): Conversion {
		if (!isDynamic(from)) return columnToDynamic(from, to, this);
		return isDynamic(to) ? identity : variantToColumn(undefined, to, this);
	}

	/** Conversions between types that are not nullable. `isNullableTarget` tells that the result may have nulls. */
	#plain(from: DataType, to: DataType, isNullableTarget: boolean): Conversion {
		if (from.id === "uint8" && to.id === "bool") return toBools;
		if (from.id === "json" || to.id === "json") {
			const conversion = jsonConversion?.(from, to, this);
			if (conversion) return conversion;
		}
		if (from.equals(to)) return identity;
		if (from.id === "nothing") return (_, rows) => to.defaults(rows);
		switch (to.id) {
			case "string":
				return (column, rows) => valuesToText(column, from, rows);
			case "fixed_string":
				return this.#toFixedString(from, to as FixedStringType);
			case "bool":
				if (isStringOrFixedString(from)) return this.wholeTexts(to, isNullableTarget);
				break;
			case "ipv4":
			case "ipv6":
				if (isStringOrFixedString(from)) return this.#toAddress(to, isNullableTarget);
				break;
			case "enum8":
			case "enum16":
				return this.#toEnum(from, to as EnumType);
			case "array":
				return arrayConversion(from, to, this);
			case "tuple":
				return tupleConversion(from, to, this);
			case "map":
				return mapConversion(from, to, this);
			case "aggregate_function":
				if (from.id === "string") return this.wholeTexts(to, false);
				return this.notSupported(from, to);
			case "json":
				throw new DbError("TYPE_MISMATCH", `Cast to JSON can be performed only from String/Map/Object/Tuple/JSON. Got: ${from.name}`);
			case "interval":
				return this.#simple(from, to);
			case "nothing":
				return this.notSupported(from, to);
		}
		if (isDecimal(to) || isDateTime64(to)) return this.#toScaled(from, to, isNullableTarget);
		if (isNullableTarget && from.id === "string") return this.#simple(from, to, true);
		const isExact = this.mode !== "cast" && (isInteger(from) || isFloat(from) || from.id === "bool");
		if (!isExact) return this.#simple(from, to);
		if (to.id === "bool") return toBools;
		if (isInteger(to) || isFloat(to)) {
			return (column, rows) => convertNumbersExactly(column, from, to as DataType & { kind: Kind }, rows, this.orNull);
		}
		if (this.orNull) return this.notSupported(from, to);
		throw new DbError("CANNOT_CONVERT_TYPE", `Conversion from ${cppName(from)} to ${to.name} is not supported`);
	}

	#simple(from: DataType, to: DataType, badTextIsNull = false): Conversion {
		const { settings } = this.context;
		return (column, rows) => convertSimple(column, from, to, rows, { settings, onBadText: badTextIsNull ? "null" : "throw" });
	}

	#toFixedString(from: DataType, to: FixedStringType): Conversion {
		if (isStringOrFixedString(from)) return (column, rows) => toFixedStrings(column, to.width, rows, this.orNull);
		if (from.id === "bool") return (column, rows) => textToFixed(valuesToText(column, from, rows), to, rows);
		throw new DbError("NOT_IMPLEMENTED", "CAST AS fixed_string is only implemented for types string and fixed_string");
	}

	/** Reads whole values of any type from strings with the settings of formats. */
	wholeTexts(to: DataType, isNullableTarget: boolean): Conversion {
		const type = isNullableTarget ? makeNullable(to) : to;
		return (column, rows, nulls) => parseWholeTexts(column, type, rows, this.format, nulls, this.orNull);
	}

	#toAddress(to: DataType, isNullableTarget: boolean): Conversion {
		const { settings } = this.context;
		const orDefault =
			isNullableTarget ||
			settings.bool("cast_ipv4_ipv6_default_on_conversion_error") ||
			settings.bool(`input_format_${to.id}_default_on_conversion_error`);
		const read = to.id === "ipv4" ? textsToIpv4 : textsToIpv6;
		return (column, rows, nulls) => read(column, rows, orDefault ? "default" : "throw", nulls);
	}

	#toEnum(from: DataType, to: EnumType): Conversion {
		if (isEnum(from)) checkEnums(from, to);
		if (isStringOrFixedString(from)) return (column, rows, nulls) => namesToEnum(column, to, rows, nulls);
		const isNative = from.id === "bool" || isFloat(from) || (isInteger(from) && !/128|256/.test(from.id));
		if (!isNative && !isEnum(from)) return this.notSupported(from, to);
		return this.#simple(from, to);
	}

	#toScaled(from: DataType, to: DataType, isNullableTarget: boolean): Conversion {
		const isWide = /128|256/.test(from.id) && !isDecimal(from);
		const isKnown =
			isInteger(from) || isFloat(from) || isDecimal(from) || /^(bool|date|date32|datetime|datetime64|string|fixed_string)$/.test(from.id);
		if (isWide || !isKnown) return this.notSupported(from, to);
		if (from.id === "string") {
			if (isNullableTarget) return this.#plainText(to, "null");
			// Times that cannot be read become 1970-01-01.
			if (isDateTime64(to)) return this.#plainText(to, "default", "best_effort_us");
		}
		if (isStringOrFixedString(from)) return this.#plainText(to, "throw");
		const overflowIsNull = this.orNull && isDecimal(to);
		const { functionName } = this;
		const { settings } = this.context;
		return (column, rows) => convertSimple(column, from, to as DecimalType, rows, { settings, functionName, overflowIsNull });
	}

	/** Reads numbers and times from strings. Errors do not tell about the types. */
	#plainText(to: DataType, onBad: "throw" | "null" | "default", parsing?: DateParsing): Conversion {
		return (column, rows) => parseTexts(column, to, rows, onBad, this.context.settings, parsing);
	}
}

const nullError = () => new DbError("CANNOT_INSERT_NULL_IN_ORDINARY_COLUMN", "Cannot convert null value to non-nullable type");
