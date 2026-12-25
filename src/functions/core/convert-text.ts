import {
	allocateVector,
	type Column,
	type ColumnBuilder,
	ColumnFixedString,
	ColumnNullable,
	ColumnString,
	ColumnVector,
	isVectorKind,
	type VectorBuilder,
	vectorWidth,
} from "../../columns/index.ts";
import { bytesToString } from "../../common/bstr.ts";
import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import {
	parseDateTime64BestEffort,
	parseDateTimeBestEffort,
	tryParseDateTime64BestEffort,
	tryParseDateTimeBestEffort,
} from "../../common/date-best-effort.ts";
import { readDateTimeText, tryReadDateTimeText } from "../../common/date-text.ts";
import { minDay } from "../../common/days.ts";
import { DbError, markTextError } from "../../common/errors.ts";
import { findHints } from "../../common/hints.ts";
import { Settings } from "../../common/settings.ts";
import { TimeZone } from "../../common/time-zone.ts";
import { columnTexts } from "../../serialization/cell-texts.ts";
import { type FormatSettings, formatSettingsFrom, newCellWriter, serializationOf, type TextMode } from "../../serialization/index.ts";
import { integerTexts } from "../../serialization/integer-texts.ts";
import { fitsInteger, readFloat, readFloatPrecisely, readInteger } from "../../serialization/read-number.ts";
import {
	type DataType,
	type DateTime64Type,
	type DateTimeType,
	DecimalType,
	type EnumType,
	type FixedStringType,
	isDateTime64,
	isDecimal,
	isFloat,
	isInteger,
	isInterval,
} from "../../types/index.ts";
import { wrapBigint } from "./numbers.ts";

/** Conversions between values and their text. The columns are plain: neither constant nor nullable. */

let plainSettings: FormatSettings | undefined;

/** Settings that no query changes: text made by casts is always the same. */
export function defaultFormatSettings(): FormatSettings {
	plainSettings ??= formatSettingsFrom(new Settings());
	return plainSettings;
}

/** The text of each value. */
export function valuesToText(column: Column, type: DataType, rows: number): ColumnString {
	if (column instanceof ColumnString) return column;
	if (type.id === "fixed_string") return trimZeros(column as ColumnFixedString, rows);
	const settings = defaultFormatSettings();
	return (
		integerTexts(column, type) ?? columnTexts(newCellWriter(type), column, settings) ?? writeTexts(column, type, rows, "plain", settings)
	);
}

/** Writes each value as a string, the way a format does. */
export function writeTexts(column: Column, type: DataType, rows: number, mode: TextMode, settings: FormatSettings): ColumnString {
	const serialization = serializationOf(type);
	const output = new ByteWriter(rows * 8);
	const offsets = new Uint32Array(rows + 1);
	for (let row = 0; row < rows; row++) {
		serialization.writeText(mode, column, row, output, settings);
		offsets[row + 1] = output.length;
	}
	return new ColumnString(offsets, output.view());
}

/** Fixed strings without the zero bytes at their end. */
function trimZeros(column: ColumnFixedString, rows: number): ColumnString {
	const { chars, width } = column;
	const offsets = new Uint32Array(rows + 1);
	const result = new Uint8Array(rows * width);
	let at = 0;
	for (let row = 0; row < rows; row++) {
		const start = row * width;
		let end = start + width;
		while (end > start && chars[end - 1] === 0) end--;
		for (let i = start; i < end; i++) result[at++] = chars[i]!;
		offsets[row + 1] = at;
	}
	return new ColumnString(offsets, result.subarray(0, at));
}

/** Strings filled up with zero bytes. Those that are too long give null if `orNull`, and else an error. */
export function toFixedStrings(column: Column, width: number, rows: number, orNull = false): Column {
	const result = new Uint8Array(rows * width);
	const nulls = new Uint8Array(orNull ? rows : 0);
	const source = column as ColumnString | ColumnFixedString;
	const { chars } = source;
	for (let row = 0; row < rows; row++) {
		const start = source instanceof ColumnString ? source.offsets[row]! : row * source.width;
		const end = source instanceof ColumnString ? source.offsets[row + 1]! : start + source.width;
		if (end - start > width) {
			if (!orNull) throw new DbError("TOO_LARGE_STRING_SIZE", `String too long for type fixed_string(${width})`);
			nulls[row] = 1;
			continue;
		}
		for (let i = start, at = row * width; i < end; i++) result[at++] = chars[i]!;
	}
	const strings = new ColumnFixedString(width, result);
	return orNull ? new ColumnNullable(strings, nulls) : strings;
}

/** What happens to text that is not a value of the type. */
export type OnBadText = "throw" | "default" | "null";
export type DateParsing = "basic" | "best_effort" | "best_effort_us";

/** Text as it stands in the memory of a column of strings. */
interface Texts {
	readonly chars: Uint8Array;
	start(row: number): number;
	end(row: number): number;
}

export function textsOf(column: Column): Texts {
	if (column instanceof ColumnString) {
		const { chars, offsets } = column;
		return { chars, start: (row) => offsets[row]!, end: (row) => offsets[row + 1]! };
	}
	const { chars, width } = column as ColumnFixedString;
	return { chars, start: (row) => row * width, end: (row) => (row + 1) * width };
}

/** Reads one value into a builder; false if there is none, which only happens if it is not strict. */
type Read = (input: ByteReader, output: ColumnBuilder, strict: boolean) => boolean;

const mostSeconds = 4294967295;

/** Reads values of a type from text in its usual form. */
function basic(type: DataType, zone: TimeZone | undefined, isPrecise: boolean): Read {
	if (isInteger(type) || isInterval(type)) {
		const { kind } = type;
		const isSigned = !kind.startsWith("u");
		const isNarrow = isVectorKind(kind);
		const bits = vectorWidth[kind] * 8;
		const isSmall = isNarrow && !kind.endsWith("64");
		return (input, output, strict) => {
			const value = readInteger(input, isSigned, strict);
			if (value === undefined || (!strict && isNarrow && !fitsInteger(value, bits, isSigned))) return false;
			// Numbers that are too large lose their upper bits.
			if (isNarrow && typeof value === "number") (output as VectorBuilder).appendInteger(value);
			else {
				const cut = wrapBigint(BigInt(value), kind);
				output.append(isSmall ? Number(cut) : cut);
			}
			return true;
		};
	}
	if (isFloat(type)) {
		const read = isPrecise ? readFloatPrecisely : readFloat;
		const isSingle = type.id === "float32";
		return (input, output, strict) => {
			const value = read(input, isSingle, strict);
			if (value !== undefined) output.append(value);
			return value !== undefined;
		};
	}
	if (type.id === "datetime") {
		return (input, output, strict) => {
			const time = strict ? readDateTimeText(input, zone!) : tryReadDateTimeText(input, zone!);
			if (time !== undefined) output.append(strict ? Math.min(Math.max(time, 0), mostSeconds) : time >>> 0);
			return time !== undefined;
		};
	}
	// Decimals may have as many digits as fit into their memory.
	const serialization = serializationOf(isDecimal(type) ? DecimalType.widest(type.id, type.scale) : type);
	return (input, output, strict) => serialization.parse("escaped", input, output, defaultFormatSettings(), strict);
}

function bestEffort(type: DataType, zone: TimeZone, american: boolean): Read {
	if (isDateTime64(type)) {
		const { scale } = type;
		return (input, output, strict) => {
			const ticks = strict
				? parseDateTime64BestEffort(input, scale, zone, american)
				: tryParseDateTime64BestEffort(input, scale, zone, american);
			if (ticks !== undefined) output.append(ticks);
			return ticks !== undefined;
		};
	}
	return (input, output, strict) => {
		const time = strict ? parseDateTimeBestEffort(input, zone, american) : tryParseDateTimeBestEffort(input, zone, american);
		if (time !== undefined) output.append(Math.min(Math.max(time, 0), mostSeconds));
		return time !== undefined;
	};
}

const isDigit = (byte: number | undefined) => byte !== undefined && byte >= 48 && byte <= 57;

/** True if all of the text was taken. A date may have a time behind it, and a fixed string zero bytes. */
function isAllRead(input: ByteReader, start: number, isFixed: boolean, isDay: boolean): boolean {
	const { bytes, end } = input;
	if (isFixed) while (input.position < end && bytes[input.position] === 0) input.position++;
	if (input.position >= end) return true;
	const next = bytes[input.position];
	if (!isDay || (next !== 32 && next !== 84)) return false;
	if (end - start === 19) return true;
	if (end - start < 21 || bytes[start + 19] !== 46) return false;
	input.position = start + 20;
	while (isDigit(bytes[input.position]) && input.position < end) input.position++;
	return input.position >= end;
}

const nativeNumbers = /^u?int(8|16|32|64)$|^float(32|64)$/;
const escapes: Record<string, string> = { "\b": "b", "\f": "f", "\n": "n", "\r": "r", "\t": "t", "\0": "0", "\\": "\\", "'": "'" };

/** Text in quotes with special characters escaped, as errors show it. */
export function quoted(text: string): string {
	return `'${text.replace(/[\b\f\n\r\t\0\\']/g, (char) => `\\${escapes[char]}`)}'`;
}

function incompletelyRead(input: ByteReader, start: number, type: DataType): DbError {
	const text = bytesToString(input.bytes, start, input.end);
	const count = input.position - start;
	const place = count > 0 ? ` at position ${count} (parsed just ${quoted(text.slice(0, count))})` : " at begin of string";
	const { name } = type;
	const note = nativeNumbers.test(name)
		? `. Note: there are to_${name}_or_zero and to_${name}_or_null functions, which returns zero/null instead of throwing exception.`
		: "";
	return new DbError("CANNOT_PARSE_TEXT", `Cannot parse string ${quoted(text)} as ${name}: parsing error${place}${note}`);
}

const needsHint = new Set([
	"CANNOT_PARSE_NUMBER",
	"CANNOT_READ_ARRAY_FROM_TEXT",
	"CANNOT_PARSE_INPUT_ASSERTION_FAILED",
	"CANNOT_PARSE_QUOTED_STRING",
	"CANNOT_PARSE_ESCAPE_SEQUENCE",
	"CANNOT_PARSE_DATE",
	"CANNOT_PARSE_DATETIME",
	"CANNOT_PARSE_UUID",
	"CANNOT_PARSE_IPV4",
	"CANNOT_PARSE_IPV6",
]);

/** Adds to an error of a conversion function which types it is about. */
export function explainError(error: unknown, from: DataType, to: DataType): unknown {
	if (!(error instanceof DbError)) return error;
	if (error.codeName === "ATTEMPT_TO_READ_AFTER_EOF") {
		return new DbError("CANNOT_PARSE_VALUE", `${error.message}: Cannot parse ${to.name} from ${from.name}, because value is too short`);
	}
	return needsHint.has(error.codeName) ? error.addMessage(`Cannot parse ${to.name} from ${from.name}`) : error;
}

/** Reads a value of a simple type from each string. The result is nullable if bad text gives null. */
export function parseTexts(
	column: Column,
	type: DataType,
	rows: number,
	onBad: OnBadText,
	settings: Settings,
	parsing: DateParsing = "basic",
	/** The type that errors tell about. */
	shownType = type,
): Column {
	if (type.id === "ipv6" && column instanceof ColumnFixedString && column.width === 16) {
		return onBad === "null" ? new ColumnNullable(column, new Uint8Array(rows)) : column;
	}
	const isDay = type.id === "date" || type.id === "date32";
	const isTime = type.id === "datetime" || isDateTime64(type);
	const zone = isTime ? TimeZone.get((type as DateTimeType | DateTime64Type).timeZone) : undefined;
	const read =
		zone && parsing !== "basic"
			? bestEffort(type, zone, parsing === "best_effort_us")
			: basic(type, zone, settings.bool("precise_float_parsing"));
	const isFixed = column instanceof ColumnFixedString;
	const { chars, start, end } = textsOf(column);
	const strict = onBad === "throw";
	const output = type.builder(rows);
	const nulls = new Uint8Array(onBad === "null" ? rows : 0);
	const input = new ByteReader(chars);
	const missing = type.id === "date32" ? minDay : isInteger(type) || type.id === "string" ? undefined : type.defaultValue();
	try {
		for (let row = 0; row < rows; row++) {
			const from = start(row);
			input.position = from;
			input.end = end(row);
			const found = read(input, output, strict);
			if (isAllRead(input, from, isFixed, isDay)) {
				if (found) continue;
			} else if (strict) throw incompletelyRead(input, from, shownType);
			else if (found) output.pop(1);
			if (missing === undefined) output.appendDefault();
			else output.append(missing);
			if (onBad === "null") nulls[row] = 1;
		}
	} catch (error) {
		throw markTextError(error);
	}
	const values = output.finish();
	return onBad === "null" ? new ColumnNullable(values, nulls) : values;
}

/**
 * Reads a value of any type from each string with the settings of formats, as `cast` does for arrays, tuples and other types made of parts.
 * Rows marked in `skip` get the default value, and so does bad text if `orDefault`.
 */
export function parseWholeTexts(
	column: Column,
	type: DataType,
	rows: number,
	settings: FormatSettings,
	skip: Uint8Array | undefined,
	orDefault = false,
): Column {
	const serialization = serializationOf(type);
	const { chars, start, end } = textsOf(column);
	const output = type.builder(rows);
	const input = new ByteReader(chars);
	for (let row = 0; row < rows; row++) {
		if (skip && skip[row] !== 0) {
			output.appendDefault();
			continue;
		}
		input.position = start(row);
		input.end = end(row);
		try {
			serialization.readText("plain", input, output, settings);
			if (!input.atEnd) {
				output.pop(1);
				throw incompletelyRead(input, start(row), type);
			}
		} catch (error) {
			if (!orDefault || !(error instanceof DbError)) throw markTextError(error);
			while (output.size > row) output.pop(1);
			output.appendDefault();
		}
	}
	return output.finish();
}

/** The numbers of the names of an enum. Rows marked in `skip` get the default value. */
export function namesToEnum(column: Column, type: EnumType, rows: number, skip: Uint8Array | undefined): Column {
	const { chars, start, end } = textsOf(column);
	const data = allocateVector(type.kind, rows) as Int8Array | Int16Array;
	for (let row = 0; row < rows; row++) {
		if (skip && skip[row] !== 0) {
			data[row] = type.defaultValue() as number;
			continue;
		}
		const name = bytesToString(chars, start(row), end(row));
		const value = type.find(name);
		if (value === undefined) throw unknownName(name, type);
		data[row] = value;
	}
	return new ColumnVector(type.kind, data);
}

function unknownName(name: string, type: EnumType): DbError {
	const known = type.values.map(([other]) => other);
	const [hint] = findHints(name, known, 1);
	return new DbError("BAD_ARGUMENTS", `Unknown element '${name}' for enum ${hint === undefined ? "" : `, maybe you meant: ['${hint}']`}`);
}

/** Text of values written into strings of a fixed width. */
export function textToFixed(texts: ColumnString, type: FixedStringType, rows: number): Column {
	const result = new Uint8Array(rows * type.width);
	const { chars, offsets } = texts;
	for (let row = 0; row < rows; row++) {
		const text = chars.subarray(offsets[row]!, offsets[row + 1]!);
		if (text.length > type.width) throw new DbError("TOO_LARGE_STRING_SIZE", "Too large string for fixed_string column");
		result.set(text, row * type.width);
	}
	return new ColumnFixedString(type.width, result);
}
