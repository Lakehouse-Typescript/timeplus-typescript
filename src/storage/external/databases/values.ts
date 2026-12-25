import {
	type ColumnBuilder,
	type FixedStringBuilder,
	NullableBuilder,
	type StringBuilder,
	type Value,
	type VectorBuilder,
} from "../../../columns/index.ts";
import { bytesToString } from "../../../common/bstr.ts";
import { ByteReader, ByteWriter } from "../../../common/bytes.ts";
import { readDateTimeText } from "../../../common/date-text.ts";
import { daysFromCivil } from "../../../common/days.ts";
import { DbError } from "../../../common/errors.ts";
import { Settings } from "../../../common/settings.ts";
import { TimeZone } from "../../../common/time-zone.ts";
import { libraryError } from "../../../formats/arrow/errors.ts";
import { Chunk } from "../../../processors/chunk.ts";
import { formatSettingsFrom, serializationOf } from "../../../serialization/index.ts";
import { type DataType, type DateTimeType, type EnumType, isNullable } from "../../../types/index.ts";

/** Values that other databases give as text. */

/** Puts the text in the bytes `[start, end)` into a column. */
export type ReadValue = (bytes: Uint8Array, start: number, end: number, output: ColumnBuilder) => void;

/** Texts for other databases do not depend on the settings of a query. */
export const plainFormat = formatSettingsFrom(new Settings());

const textOf = (bytes: Uint8Array, start: number, end: number): string => bytesToString(bytes, start, end);

/** Whole numbers are cut to the width of the column. */
function readInteger(bytes: Uint8Array, start: number, end: number, output: ColumnBuilder): void {
	let at = start;
	const first = bytes[at];
	if (first === 45 || first === 43) at++;
	let value = 0;
	for (let i = at; i < end; i++) {
		const digit = bytes[i]! - 48;
		if (digit < 0 || digit > 9) throw new DbError("CANNOT_PARSE_NUMBER", `Cannot parse integer: '${textOf(bytes, start, end)}'`);
		value = value * 10 + digit;
	}
	if (at === end) throw new DbError("CANNOT_PARSE_NUMBER", "Cannot parse integer: ''");
	const kind = (output as VectorBuilder).kind;
	const isLong = kind === "i64" || kind === "u64";
	if (end - at <= 15) {
		if (first === 45) value = -value;
		if (isLong) (output as VectorBuilder).appendInteger(value);
		else output.append(value);
	} else {
		const whole = BigInt(textOf(bytes, start, end));
		output.append(isLong ? whole : Number(BigInt.asIntN(32, whole)));
	}
}

/**
 * The day number of `YYYY-MM-DD…` or `YYYYMMDD…`. Like in Proton, a date that a column cannot have becomes the first day,
 * and so does everything else that is long enough, such as `0000-00-00` and `infinity`.
 */
export function dayOf(bytes: Uint8Array, start: number, end: number): number {
	const short = bytes[start + 4] === 45 ? 0 : 1;
	if (end - start < 10 - 2 * short) throw libraryError("std::runtime_error", `Cannot parse LocalDate: ${textOf(bytes, start, end)}`);
	const pair = (at: number): number => (bytes[at]! - 48) * 10 + bytes[at + 1]! - 48;
	const year = (pair(start) * 100 + pair(start + 2)) & 0xffff;
	const month = pair(start + 5 - short) & 0xff;
	const day = pair(start + 8 - 2 * short) & 0xff;
	if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) return 0;
	return year > 2299 ? daysFromCivil(2299, 12, 31) : daysFromCivil(year, month, day);
}

const readFloat = (bytes: Uint8Array, start: number, end: number, output: ColumnBuilder): void => {
	const text = textOf(bytes, start, end);
	const value = Number(text);
	if (!Number.isNaN(value) && text !== "") output.append(value);
	else if (/^nan$/i.test(text)) output.append(Number.NaN);
	else if (/^[-+]?inf(inity)?$/i.test(text)) output.append(text.startsWith("-") ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY);
	else throw new DbError("CANNOT_PARSE_NUMBER", `Cannot parse floating point number: '${text}'`);
};

const readDay: ReadValue = (bytes, start, end, output) => output.append(dayOf(bytes, start, end));

/** Reads values as the text formats do. */
function readerOf(type: DataType): ReadValue {
	const serialization = serializationOf(type);
	return (bytes, start, end, output) => serialization.readText("plain", new ByteReader(bytes, start, end), output, plainFormat);
}

/** How values of a type are read, which must not be nullable. Throws for types that other databases do not have. */
export function valueReader(type: DataType): ReadValue {
	switch (type.id) {
		case "uint8":
		case "uint16":
		case "uint32":
		case "uint64":
		case "int8":
		case "int16":
		case "int32":
		case "int64":
			return readInteger;
		case "float32":
		case "float64":
			return readFloat;
		case "string":
			return (bytes, start, end, output) => (output as StringBuilder).appendBytes(bytes, start, end);
		case "fixed_string":
			return (bytes, start, end, output) => (output as FixedStringBuilder).appendBytes(bytes, start, end);
		case "date":
		case "date32":
			return readDay;
		case "datetime": {
			const zone = TimeZone.get((type as DateTimeType).timeZone);
			return (bytes, start, end, output) => {
				const time = readDateTimeText(new ByteReader(bytes, start, end), zone);
				output.append(Math.max(time, 0));
			};
		}
		case "enum8":
		case "enum16":
			return (bytes, start, end, output) => {
				const name = textOf(bytes, start, end);
				const value = (type as EnumType).find(name);
				if (value === undefined) throw new DbError("UNKNOWN_ELEMENT_OF_ENUM", `Unknown element '${name}' for enum`);
				output.append(value);
			};
		case "uuid":
		case "datetime64":
		case "decimal32":
		case "decimal64":
		case "decimal128":
		case "decimal256":
			return readerOf(type);
		default:
			throw new DbError("UNKNOWN_TYPE", `Unsupported type ${type.name}`);
	}
}

/** Puts a text that is no `NULL` into a column that may be nullable. */
export function appendText(read: ReadValue, bytes: Uint8Array, start: number, end: number, output: ColumnBuilder): void {
	if (output instanceof NullableBuilder) {
		read(bytes, start, end, output.nested);
		output.commit(false);
	} else read(bytes, start, end, output);
}

/** Collects rows of values that come as text. */
export class TextRows {
	readonly #types: readonly DataType[];
	readonly #readers: readonly ReadValue[];
	#builders: ColumnBuilder[] = [];
	rows = 0;
	/** Bytes of the texts. */
	bytes = 0;

	constructor(types: readonly DataType[], readers: readonly ReadValue[]) {
		this.#types = types;
		this.#readers = readers;
	}

	#begin(): void {
		this.#builders = this.#types.map((type) => type.createColumn().builder());
	}

	/** Starts a row. */
	next(): void {
		if (this.rows++ === 0) this.#begin();
	}

	append(column: number, bytes: Uint8Array, start: number, end: number): void {
		this.bytes += end - start;
		appendText(this.#readers[column]!, bytes, start, end, this.#builders[column]!);
	}

	/** Columns that cannot have it get the default value. */
	appendNull(column: number): void {
		this.#builders[column]!.appendDefault();
	}

	/** All rows since the last call. */
	take(): Chunk {
		if (this.rows === 0) this.#begin();
		const chunk = new Chunk(
			this.#builders.map((builder) => builder.finish()),
			this.rows,
		);
		this.rows = 0;
		this.bytes = 0;
		return chunk;
	}
}

/** The type behind `nullable`. */
export const plainType = (type: DataType): DataType => (isNullable(type) ? type.nested : type);

/** A value as other databases take it in quotes. */
export function textOfValue(value: Value, type: DataType): string {
	const output = new ByteWriter();
	serializationOf(type).writeText("plain", type.columnOf([value]), 0, output, plainFormat);
	return output.toString();
}
