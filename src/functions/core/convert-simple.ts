import { type Column, ColumnFixedString, ColumnNullable, ColumnVector, ColumnWide } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import type { Settings } from "../../common/settings.ts";
import { TimeZone } from "../../common/time-zone.ts";
import { ipv6Text } from "../../serialization/quoted.ts";
import {
	type DataType,
	getServerTimeZone,
	isDateTime,
	isDateTime64,
	isDecimal,
	isEnum,
	isInterval,
	isNumber,
	isStringOrFixedString,
} from "../../types/index.ts";
import { plainType } from "../function.ts";
import {
	columnName,
	convertNumbers,
	fromScaled,
	isScaled,
	type Kind,
	kindName,
	type ScaledType,
	toBools,
	toScaled,
} from "./convert-numbers.ts";
import { type DateParsing, explainError, type OnBadText, parseTexts, toFixedStrings, valuesToText } from "./convert-text.ts";
import { toDateTime64, toDateTimes, toDays } from "./convert-times.ts";

/** How the functions `to_<type>` convert values, which casts do too. The columns are plain: neither constant nor nullable. */

export interface ConvertOptions {
	readonly settings: Settings;
	/** The name for messages; by default `to_<type>`. */
	readonly functionName?: string | undefined;
	readonly onBadText?: OnBadText | undefined;
	readonly parsing?: DateParsing | undefined;
	/** The days of times are those of this time zone instead of that of the type. */
	readonly zone?: (() => TimeZone) | undefined;
	/** Numbers that do not fit into a decimal give null. */
	readonly overflowIsNull?: boolean | undefined;
}

const isPlainNumber = (type: DataType) => type.id === "bool" || (isNumber(type) && !isDecimal(type));
const isDay = (type: DataType) => type.id === "date" || type.id === "date32";
/** True for types that conversions take as the integers they are made of. */
const isLikeNumber = (type: DataType) => isPlainNumber(type) || isEnum(type) || isDay(type) || isDateTime(type);

function targetName(type: DataType): string {
	if (type.id === "bool") return "uint8";
	return isInterval(type) ? `interval_${type.unit}` : type.id;
}

/** What the type is called in messages about conversions of numbers: the name of its C++ type. */
function valueName(type: DataType): string {
	if (isScaled(type) || !("kind" in type) || type.id === "ipv4") return type.id;
	return kindName(type.kind as Kind);
}

const unquoted = (name: string) =>
	new DbError("NOT_IMPLEMENTED", `Conversion between numeric types and ${name} is not supported. Probably the passed ${name} is unquoted`);

const notSupported = (from: DataType, to: DataType) =>
	new DbError("NOT_IMPLEMENTED", `Conversion from ${valueName(from)} to ${valueName(to)} is not supported`);

function ipv4ToIpv6(column: Column, rows: number): Column {
	const { data } = column as ColumnVector;
	const chars = new Uint8Array(rows * 16);
	for (let row = 0; row < rows; row++) {
		const address = data[row] as number;
		chars.set([255, 255, address >>> 24, address >>> 16, address >>> 8, address], row * 16 + 10);
	}
	return new ColumnFixedString(16, chars);
}

function ipv6ToIpv4(column: Column, rows: number): Column {
	const { chars } = column as ColumnFixedString;
	const data = new Uint32Array(rows);
	for (let row = 0; row < rows; row++) {
		const at = row * 16;
		for (let i = 0; i < 12; i++) {
			if (chars[at + i] === (i < 10 ? 0 : 255)) continue;
			throw new DbError("CANNOT_CONVERT_TYPE", `IPv6 ${ipv6Text(column.get(row) as string)} in column ipv6 is not in IPv4 mapping block`);
		}
		data[row] = chars[at + 12]! * 16777216 + (chars[at + 13]! << 16) + (chars[at + 14]! << 8) + chars[at + 15]!;
	}
	return new ColumnVector("u32", data);
}

/** The 16 bytes of each address as a number. */
const wordsOfText = (column: Column) => new ColumnWide("u128", new BigUint64Array((column as ColumnFixedString).chars.slice().buffer));

/** The halves of a uuid the other way round. */
function uuidToNumber(column: Column, to: DataType & { kind: Kind }, rows: number): Column {
	const words = (column as ColumnWide).data.slice();
	for (let row = 0; row < rows; row++) {
		const high = words[2 * row]!;
		words[2 * row] = words[2 * row + 1]!;
		words[2 * row + 1] = high;
	}
	return new (column.constructor as typeof ColumnWide)(to.kind as "u128", words);
}

const integersOfIpv4 = ["uint32", "uint64", "uint128", "uint256"];
const sourcesOfIpv4 = ["uint8", "bool", "uint16", "uint32", "uint64"];

/** Conversions of `uuid`, `ipv4` and `ipv6` from and to other types than text. */
function convertIds(column: Column, from: DataType, to: DataType & { kind: Kind }, rows: number): Column {
	if (from.id === "uuid" && to.id === "uint128") return uuidToNumber(column, to, rows);
	if (from.id === "uuid" || to.id === "uuid") throw unquoted("uuid");
	if (from.id === "ipv4") {
		if (to.id === "ipv6") return ipv4ToIpv6(column, rows);
		if (integersOfIpv4.includes(to.id)) return convertNumbers(column, to.kind, rows);
		throw notSupported(from, to);
	}
	if (to.id === "ipv4") {
		if (from.id === "ipv6") return ipv6ToIpv4(column, rows);
		if (sourcesOfIpv4.includes(from.id)) return convertNumbers(column, "u32", rows);
		throw notSupported(from, to);
	}
	throw unquoted("IPv6");
}

const ids = ["uuid", "ipv4", "ipv6"];
const isId = (type: DataType) => ids.includes(type.id);

/** Changes values of one type into another one, both of them without parts. The result is nullable if the options say so. */
export function convertSimple(column: Column, from: DataType, to: DataType, rows: number, options: ConvertOptions): Column {
	const name = () => options.functionName ?? `to_${targetName(to)}`;
	if (to.id === "string") return valuesToText(column, from, rows);
	if (isStringOrFixedString(from)) {
		if (to.id === "fixed_string") return toFixedStrings(column, (to as DataType & { width: number }).width, rows);
		try {
			return parseTexts(column, to, rows, options.onBadText ?? "throw", options.settings, options.parsing);
		} catch (error) {
			throw explainError(error, from, to);
		}
	}
	const isKnown = isLikeNumber(from) || isScaled(from) || isId(from);
	if (!isKnown) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${plainType(from).name} of argument of function ${name()}`);
	if (from.equals(to)) return column;
	if (isDecimal(from) && !isScaled(to) && !isPlainNumber(to)) throw illegalColumn(column, from, name());
	if (isDecimal(to) && !isScaled(from) && !isPlainNumber(from)) throw illegalColumn(column, from, name());
	if (isEnum(from) && isDateTime64(to)) throw new DbError("CANNOT_CONVERT_TYPE", "Unsupported data type in conversion function");
	if (rows === 0 && (isId(from) || isId(to))) return to.createColumn();
	const zone = options.zone ?? (() => TimeZone.get("timeZone" in from ? (from.timeZone as string) : getServerTimeZone()));
	if (to.id === "date" || to.id === "date32") {
		if (!isId(from)) return toDays(column, from, to as Parameters<typeof toDays>[2], zone, rows);
	} else if (isDateTime(to)) {
		if (!isId(from)) return toDateTimes(column, from, TimeZone.get(to.timeZone), rows);
	} else if (isDateTime64(to)) {
		if (!isId(from)) return toDateTime64(column, from, to, TimeZone.get(to.timeZone), rows);
	}
	if (to.id === "bool") return toBools(from.id === "ipv6" ? wordsOfText(column) : column, rows);
	const target = to as DataType & { kind: Kind };
	if (isId(from) || isId(to)) return convertIds(column, from, target, rows);
	if (isScaled(to)) return toScaled(column, from, to, rows, options.overflowIsNull);
	if (isScaled(from)) {
		if (isInterval(to)) throw new DbError("CANNOT_CONVERT_TYPE", "Unsupported data type in conversion function");
		return fromScaled(column, from as ScaledType, target.kind, rows, options.overflowIsNull);
	}
	return convertNumbers(column, target.kind, rows);
}

function illegalColumn(column: Column, from: DataType, name: string): DbError {
	return new DbError("ILLEGAL_COLUMN", `Illegal column ${columnName(column, from)} of first argument of function ${name}`);
}

/** The column as a nullable one without nulls, if it is not nullable yet. */
export const asNullable = (column: Column, rows: number): ColumnNullable =>
	column instanceof ColumnNullable ? column : new ColumnNullable(column, new Uint8Array(rows));
