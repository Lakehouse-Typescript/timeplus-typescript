import {
	type Column,
	type ColumnBuilder,
	ColumnFixedString,
	ColumnNothing,
	ColumnString,
	type ColumnVector,
	type FixedStringBuilder,
	type StringBuilder,
} from "../columns/index.ts";
import { stringToBytes } from "../common/bstr.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { findHints } from "../common/hints.ts";
import { type Kernels, kernels } from "../common/kernels/index.ts";
import type { BoolType, DataType, DecimalType, EnumType, FixedStringType } from "../types/index.ts";
import { BaseSerialization, PlainSerialization, readFixed } from "./base.ts";
import type { FormatSettings } from "./format-settings.ts";
import { appendWhole, FixedWidthSerialization, parseTrueOrFalse } from "./number.ts";
import { readJsonField } from "./read-field.ts";
import { readDecimal, readFloat, readInteger, readIntegerChecked, type Whole } from "./read-number.ts";
import {
	endOfInput,
	matchAnyCase,
	nextBytes,
	notExpected,
	type Piece,
	pieceOf,
	readCsvString,
	readEscaped,
	readJsonBrackets,
	readJsonString,
	readQuoted,
	readRest,
	readUntilTab,
	takeByte,
	tryByte,
} from "./read-text.ts";
import type { TextMode } from "./serialization.ts";
import { writeCsvString, writeDecimal, writeDecimal64, writeEscaped, writeJsonString, writeQuoted, writeXmlText } from "./write-text.ts";

/** Writes bytes as the text of a string. */
export function writeStringText(
	mode: TextMode,
	output: ByteWriter,
	settings: FormatSettings,
	bytes: Uint8Array,
	start = 0,
	end: number = bytes.length,
): void {
	switch (mode) {
		case "plain":
		case "raw":
			output.append(bytes.subarray(start, end));
			break;
		case "escaped":
			writeEscaped(output, bytes, start, end);
			break;
		case "quoted":
			writeQuoted(output, bytes, start, end);
			break;
		case "csv":
			writeCsvString(output, bytes, start, end);
			break;
		case "json":
			writeJsonString(output, bytes, start, end, settings.json.escapeSlashes);
			break;
		case "xml":
			writeXmlText(output, bytes, start, end);
	}
}

/** Reads the text of a string. What comes back is valid until the next read. */
export function readStringText(mode: TextMode, input: ByteReader, settings: FormatSettings, strict: boolean): Piece | undefined {
	switch (mode) {
		case "escaped":
			return readEscaped(input, settings.tsv.crlfInput);
		case "quoted":
			return readQuoted(input, strict, true);
		case "csv":
			return readCsvString(input, settings.csv, false, strict);
		case "json":
			return readJsonString(input, settings.json, strict);
		case "raw":
			return readUntilTab(input);
		default:
			return readRest(input);
	}
}

/** Reads a string of JSON, or another value whose text becomes the string where the settings allow that. */
function readJsonAsString(input: ByteReader, settings: FormatSettings, strict: boolean): Piece | undefined {
	const { json } = settings;
	const first = input.peek();
	if (first === 34 || first < 0) return readJsonString(input, json, strict);
	if (json.readObjectsAsStrings && first === 123) return readJsonBrackets(input, 123, strict);
	if (json.readArraysAsStrings && first === 91) return readJsonBrackets(input, 91, strict);
	if (json.readBoolsAsStrings && (first === 116 || first === 102)) {
		const start = input.position;
		return parseTrueOrFalse(input, strict) === undefined ? undefined : pieceOf(input.bytes, start, input.position);
	}
	if (!json.readNumbersAsStrings) return readJsonString(input, json, strict);
	const field = readJsonField(input, json, strict);
	if (!field) return undefined;
	const { bytes, start, end } = field;
	const number = new ByteReader(bytes, start, end);
	if (readFloat(number, false, false) !== undefined && number.atEnd) return pieceOf(bytes, start, end);
	if (strict) throw new DbError("INCORRECT_DATA", `Cannot parse JSON String value here: ${pieceOf(bytes, start, end)}`);
	return undefined;
}

function checkStringSize(size: number, settings: FormatSettings): void {
	const limit = settings.binary.maxStringSize;
	if (limit !== 0 && size > limit) {
		throw new DbError(
			"TOO_LARGE_STRING_SIZE",
			`Too large string size: ${size}. The maximum is: ${limit}. To increase the maximum, use setting format_binary_max_string_size`,
		);
	}
}

/** So many texts and more are read by a kernel, in pieces of so many bytes. */
const LEAST_FOR_KERNEL = 32;
const PIECE = 1 << 16;
/** What is where in the memory of the kernel: the piece, its texts, the place behind the last of them, and their ends. */
const TEXTS = PIECE + 32;
const PLACE = 2 * TEXTS;
const ENDS = PLACE + 4;

/** More bytes than this are written without a kernel, as they would take a lot of memory twice. */
const MOST_FOR_KERNEL = 1 << 24;

export class StringSerialization extends PlainSerialization {
	protected writeRows(column: Column, start: number, end: number, output: ByteWriter): void {
		const { chars, offsets } = column as ColumnString;
		const total = offsets[end]! - offsets[start]!;
		output.reserve(total + (end - start) * 5);
		const quick = end - start >= LEAST_FOR_KERNEL && total <= MOST_FOR_KERNEL ? kernels() : undefined;
		if (quick) {
			this.#writeInKernel(quick, offsets.subarray(start, end + 1), chars, output);
			return;
		}
		const { bytes } = output;
		let at = output.length;
		let from = offsets[start]!;
		for (let row = start; row < end; row++) {
			const to = offsets[row + 1]!;
			const size = to - from;
			let rest = size;
			while (rest > 127) {
				bytes[at++] = (rest & 127) | 128;
				rest >>>= 7;
			}
			bytes[at++] = rest;
			if (size < 40) while (from < to) bytes[at++] = chars[from++]!;
			else {
				bytes.set(chars.subarray(from, to), at);
				at += size;
				from = to;
			}
		}
		output.length = at;
	}

	#writeInKernel({ run, bytes }: Kernels, offsets: Uint32Array, chars: Uint8Array, output: ByteWriter): void {
		const rows = offsets.length - 1;
		const first = offsets[0]!;
		const total = offsets[rows]! - first;
		const charsAt = offsets.byteLength;
		const at = charsAt + total + 16;
		const memory = bytes(at + total + 5 * rows + 16);
		memory.set(new Uint8Array(offsets.buffer, offsets.byteOffset, offsets.byteLength));
		memory.set(chars.subarray(first, first + total), charsAt);
		const stop = run.texts_write(0, rows, charsAt - first, at);
		output.bytes.set(memory.subarray(at, stop), output.length);
		output.length += stop - at;
	}

	protected readRows(rows: number, input: ByteReader): Column {
		const quick = rows >= LEAST_FOR_KERNEL ? kernels() : undefined;
		return quick ? this.#readInKernel(quick, rows, input) : this.#readSlowly(rows, input);
	}

	/** Reads pieces of the input that have many texts each. A text that is not complete in its piece is read alone. */
	#readInKernel(quick: Kernels, rows: number, input: ByteReader): Column {
		const { bytes, end } = input;
		const offsets = new Uint32Array(rows + 1);
		let chars: Uint8Array<ArrayBufferLike> = new Uint8Array(Math.min(end - input.position, 2 * PIECE));
		let row = 0;
		const append = (piece: Uint8Array): void => {
			const start = offsets[row]!;
			const total = start + piece.length;
			if (total > chars.length) {
				// The other rows need as much as those so far, but not more than there is.
				const more = new Uint8Array(Math.max(total, Math.min(start + end - input.position, Math.ceil((total * rows * 1.02) / (row + 1)))));
				more.set(chars.subarray(0, start));
				chars = more;
			}
			chars.set(piece, start);
		};
		while (row < rows && input.position < end) {
			const { position } = input;
			const size = Math.min(PIECE, end - position);
			const memory = quick.bytes(ENDS + 4 * PIECE);
			memory.set(bytes.subarray(position, position + size));
			const count = quick.run.texts_read(0, size, rows - row, offsets[row]!, ENDS, TEXTS, PLACE);
			if (count === 0) {
				const text = (this.#readSlowly(1, input) as ColumnString).chars;
				append(text);
				offsets[row + 1] = offsets[row]! + text.length;
				row++;
				continue;
			}
			const words = new Uint32Array(memory.buffer, PLACE, count + 1);
			append(memory.subarray(TEXTS, TEXTS + words[count]! - offsets[row]!));
			offsets.set(words.subarray(1), row + 1);
			row += count;
			input.position = position + words[0]!;
		}
		return new ColumnString(offsets.subarray(0, row + 1), chars.subarray(0, offsets[row]!));
	}

	#readSlowly(rows: number, input: ByteReader): Column {
		const { bytes, end } = input;
		const start = input.position;
		// The first pass finds where the values are, the second one copies them.
		const offsets = new Uint32Array(rows + 1);
		let at = start;
		let total = 0;
		let row = 0;
		for (; row < rows && at < end; row++) {
			let size = bytes[at++]!;
			if (size > 127) {
				input.position = at - 1;
				size = input.varUInt();
				at = input.position;
				if (size > 2 ** 34) {
					throw new DbError("TOO_LARGE_STRING_SIZE", `Too large string size: ${size}. The maximum is: ${2 ** 34}.`);
				}
			}
			if (at + size > end) {
				input.position = at;
				input.need(size);
			}
			at += size;
			total += size;
			offsets[row + 1] = total;
		}
		input.position = at;
		// Short values are copied in whole words, so there is room behind the last one for the bytes that are too many.
		const chars = new Uint8Array(total + 8);
		const source = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const target = new DataView(chars.buffer);
		const safe = bytes.length - 40;
		let from = start;
		let to = 0;
		for (let i = 1; i <= row; i++) {
			while (bytes[from]! > 127) from++;
			from++;
			const last = offsets[i]!;
			const size = last - to;
			if (size <= 40 && from <= safe) {
				for (let k = 0; k < size; k += 8) {
					target.setInt32(to + k, source.getInt32(from + k, true), true);
					target.setInt32(to + k + 4, source.getInt32(from + k + 4, true), true);
				}
			} else if (size <= 40) for (let k = 0; k < size; k++) chars[to + k] = bytes[from + k]!;
			else chars.set(bytes.subarray(from, from + size), to);
			from += size;
			to = last;
		}
		return new ColumnString(offsets.subarray(0, row + 1), chars.subarray(0, total));
	}

	writeBinary(column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const { chars, offsets } = column as ColumnString;
		const size = offsets[row + 1]! - offsets[row]!;
		checkStringSize(size, settings);
		output.varUInt(size);
		output.append(chars.subarray(offsets[row]!, offsets[row + 1]!));
	}

	readBinary(input: ByteReader, output: ColumnBuilder, settings: FormatSettings): void {
		const size = input.varUInt();
		checkStringSize(size, settings);
		input.need(size);
		(output as StringBuilder).appendBytes(input.bytes, input.position, input.position + size);
		input.position += size;
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const { chars, offsets } = column as ColumnString;
		writeStringText(mode, output, settings, chars, offsets[row]!, offsets[row + 1]!);
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		const piece = mode === "json" ? readJsonAsString(input, settings, strict) : readStringText(mode, input, settings, strict);
		if (!piece) return false;
		(output as StringBuilder).appendBytes(piece.bytes, piece.start, piece.end);
		return true;
	}
}

/** Values of a fixed number of bytes in columns of fixed strings. */
export abstract class FixedBytesSerialization extends PlainSerialization {
	readonly width: number;

	constructor(type: DataType, width: number) {
		super(type);
		this.width = width;
	}

	protected writeRows(column: Column, start: number, end: number, output: ByteWriter): void {
		output.append((column as ColumnFixedString).chars.subarray(start * this.width, end * this.width));
	}

	protected readRows(rows: number, input: ByteReader): Column {
		if (input.remaining < rows * this.width && input.remaining % this.width !== 0) {
			throw new DbError(
				"CANNOT_READ_ALL_DATA",
				`Cannot read all data of type fixed_string. Bytes read:${input.remaining}. String size:${this.width}.`,
			);
		}
		return new ColumnFixedString(this.width, new Uint8Array(readFixed(input, rows, this.width)));
	}

	writeBinary(column: Column, row: number, output: ByteWriter): void {
		this.writeRows(column, row, row + 1, output);
	}

	readBinary(input: ByteReader, output: ColumnBuilder): void {
		(output as FixedStringBuilder).appendBytes(input.take(this.width));
	}
}

export class FixedStringSerialization extends FixedBytesSerialization {
	constructor(type: FixedStringType) {
		super(type, type.width);
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		writeStringText(mode, output, settings, (column as ColumnFixedString).chars, row * this.width, (row + 1) * this.width);
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		const piece = readStringText(mode, input, settings, strict);
		if (!piece) return false;
		if (piece.length > this.width) {
			if (strict) throw new DbError("TOO_LARGE_STRING_SIZE", `Too large value for fixed_string(${this.width})`);
			return false;
		}
		(output as FixedStringBuilder).appendBytes(piece.bytes, piece.start, piece.end);
		return true;
	}
}

/** The number of a name in an enum, which has to be one of its names. */
export function enumValue(type: EnumType, name: string): number {
	const value = type.find(name);
	if (value !== undefined) return value;
	const [hint] = findHints(
		name,
		type.values.map(([known]) => known),
		1,
	);
	throw new DbError("BAD_ARGUMENTS", `Unknown element '${name}' for enum ${hint === undefined ? "" : `, maybe you meant: ['${hint}']`}`);
}

export class EnumSerialization extends FixedWidthSerialization {
	declare readonly type: EnumType;
	readonly #names = new Map<number, Uint8Array>();

	constructor(type: EnumType) {
		super(type, type.kind);
		for (const [name, value] of type.values) this.#names.set(value, stringToBytes(name));
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const value = (column as ColumnVector).data[row] as number;
		writeStringText(mode, output, settings, this.#names.get(value) ?? stringToBytes(this.type.nameOf(value)));
	}

	#parseNumber(input: ByteReader, strict: boolean): number | undefined {
		const bits = this.width * 8;
		const value = strict ? readInteger(input, true, true) : readIntegerChecked(input, bits, true);
		if (value === undefined) return undefined;
		const id = Number(BigInt.asIntN(bits, BigInt(value)));
		if (strict) this.type.nameOf(id);
		return this.#names.has(id) ? id : undefined;
	}

	/** The number of a name; a name that is missing may be a number if `mode` allows that. */
	#find(name: string, orNumber: boolean, strict: boolean): number | undefined {
		const value = this.type.find(name);
		if (value !== undefined) return value;
		if (orNumber) {
			const bits = this.width * 8;
			const input = new ByteReader(stringToBytes(name));
			const number = strict ? readInteger(input, true, true) : readIntegerChecked(input, bits, true);
			if (number !== undefined && input.atEnd) {
				const id = Number(BigInt.asIntN(bits, BigInt(number)));
				if (this.#names.has(id)) return id;
			}
		}
		if (!strict) return undefined;
		return enumValue(this.type, name);
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		if (mode === "raw") return this.parseRaw(input, output, settings, strict);
		const asNumber =
			mode === "csv"
				? settings.csv.enumAsNumber
				: mode === "json"
					? !input.atEnd && input.peek() !== 34
					: mode !== "quoted" && settings.tsv.enumAsNumber;
		let value: number | undefined;
		if (asNumber) value = this.#parseNumber(input, strict);
		else {
			const piece = readStringText(mode, input, settings, strict);
			if (piece) value = this.#find(piece.toString(), mode !== "quoted" && mode !== "json", strict);
		}
		if (value === undefined) return false;
		output.append(value);
		return mode !== "plain" || this.finishWhole(input, output, settings, strict, "enum");
	}
}

/** Reads one of the many words for true and false. */
function parseAnyBool(input: ByteReader): boolean | undefined {
	const has = (text: string) => matchAnyCase(input, text);
	const letter = (char: string) => {
		if (input.atEnd || (input.peek() | 32) !== char.charCodeAt(0)) return false;
		input.position++;
		return true;
	};
	if (tryByte(input, 49)) return true;
	if (tryByte(input, 48)) return false;
	if (letter("t")) return letter("r") && !has("ue") ? undefined : true;
	if (letter("f")) return letter("a") && !has("lse") ? undefined : false;
	if (letter("y")) return letter("e") && !letter("s") ? undefined : true;
	if (letter("n")) {
		letter("o");
		return false;
	}
	if (letter("o")) return letter("n") ? true : has("ff") ? false : undefined;
	if (has("enable")) {
		letter("d");
		return true;
	}
	if (has("disable")) {
		letter("d");
		return false;
	}
	return undefined;
}

const trueText = stringToBytes("true");
const falseText = stringToBytes("false");

export class BoolSerialization extends FixedWidthSerialization {
	constructor(type: BoolType) {
		super(type, type.kind);
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const value = (column as ColumnVector).data[row] !== 0;
		if (mode === "json" || mode === "quoted" || mode === "xml") output.append(value ? trueText : falseText);
		else output.text(value ? settings.boolTrue : settings.boolFalse);
	}

	/** With indentation it is the number below, not a word. */
	override writeJsonPretty(column: Column, row: number, output: ByteWriter): void {
		output.u8((column as ColumnVector).data[row] === 0 ? 48 : 49);
	}

	/** Reads any word for true or false in front of a byte for which `ends` is true. */
	#parseWord(input: ByteReader, settings: FormatSettings, strict: boolean, ends: (byte: number) => boolean): boolean | undefined {
		const start = input.position;
		if (input.tryText(settings.boolTrue) && ends(input.peek())) return true;
		input.position = start;
		if (input.tryText(settings.boolFalse) && ends(input.peek())) return false;
		input.position = start;
		const value = parseAnyBool(input);
		if (value !== undefined && ends(input.peek())) return value;
		input.position = start;
		if (!strict) return undefined;
		throw new DbError(
			"CANNOT_PARSE_BOOL",
			`Cannot parse boolean value here: '${nextBytes(input, 10)}', should be '${settings.boolTrue}' or '${settings.boolFalse}' controlled by setting bool_true_representation and bool_false_representation or one of True/False/T/F/Y/N/Yes/No/On/Off/Enable/Disable/Enabled/Disabled/1/0`,
		);
	}

	#parseJson(input: ByteReader, strict: boolean): boolean | undefined {
		const first = input.peek();
		if (first === 116 || first === 102) return parseTrueOrFalse(input, strict);
		if (first === 48 || first === 49) return input.u8() === 49;
		if (strict) throw new DbError("CANNOT_PARSE_BOOL", "Invalid boolean value, should be true/false, 1/0.");
		return undefined;
	}

	#parseQuoted(input: ByteReader, settings: FormatSettings, strict: boolean): boolean | undefined {
		const word = (text: string) => matchAnyCase(input, text) || (strict && notExpected(text, input));
		switch (input.peek()) {
			case 116:
			case 84:
				return word("true") ? true : undefined;
			case 102:
			case 70:
				return word("false") ? false : undefined;
			case 49:
			case 48:
				// The digit stays in the input, as in Proton, so that arrays such as [1] cannot be read.
				return input.peek() === 49;
			case 39: {
				input.position++;
				const value = this.#parseWord(input, settings, strict, (byte) => byte === 39);
				return value !== undefined && takeByte(input, 39, strict) ? value : undefined;
			}
		}
		if (!strict) return undefined;
		throw new DbError(
			"CANNOT_PARSE_BOOL",
			`Cannot parse boolean value here: '${nextBytes(input, 10)}', should be true/false, 1/0 or on of True/False/T/F/Y/N/Yes/No/On/Off/Enable/Disable/Enabled/Disabled/1/0 in quotes`,
		);
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		if (input.atEnd) {
			if (strict) throw new DbError("CANNOT_PARSE_BOOL", "Expected boolean value but get EOF.");
			return false;
		}
		let value: boolean | undefined;
		if (mode === "json") value = this.#parseJson(input, strict);
		else if (mode === "quoted") value = this.#parseQuoted(input, settings, strict);
		else {
			const { delimiter } = settings.csv;
			value = this.#parseWord(
				input,
				settings,
				strict,
				mode === "plain"
					? (byte) => byte < 0
					: mode === "csv"
						? (byte) => byte < 0 || byte === delimiter || byte === 10 || (!strict && byte === 13)
						: (byte) => byte < 0 || byte === 9 || byte === 10,
			);
		}
		if (value === undefined) return false;
		output.append(value ? 1 : 0);
		return true;
	}
}

export class DecimalSerialization extends FixedWidthSerialization {
	declare readonly type: DecimalType;

	constructor(type: DecimalType) {
		super(type, type.kind);
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const quote = mode === "json" && settings.json.quoteDecimals;
		if (quote) output.u8(34);
		const { scale } = this.type;
		if (this.width === 4) {
			const value = (column as ColumnVector).data[row] as number;
			writeDecimal64(output, value, value >> 31, scale, settings.decimalTrailingZeros);
		} else if (this.width === 8) {
			const { words } = column as ColumnVector;
			writeDecimal64(output, words[2 * row]!, words[2 * row + 1]!, scale, settings.decimalTrailingZeros);
		} else writeDecimal(output, column.get(row) as bigint, scale, settings.decimalTrailingZeros);
		if (quote) output.u8(34);
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		if (mode === "raw") return this.parseRaw(input, output, settings, strict);
		let quote = 0;
		if (mode === "csv") {
			if (input.atEnd) return strict ? endOfInput() : false;
			const first = input.peek();
			if (first === 34 || first === 39) quote = first;
		} else if (mode === "json" && input.peek() === 34) quote = 34;
		if (quote !== 0) input.position++;
		const value: Whole | undefined = readDecimal(input, this.type.precision, this.type.scale, strict, !strict);
		if (value === undefined || (quote !== 0 && !takeByte(input, quote, strict))) return false;
		appendWhole(output, value, this.kind);
		return mode !== "plain" || this.finishWhole(input, output, settings, strict, "decimal");
	}
}

/** Columns of the type of `NULL` alone, whose values cannot be written. */
export class NothingSerialization extends PlainSerialization {
	protected writeRows(_column: Column, start: number, end: number, output: ByteWriter): void {
		for (let row = start; row < end; row++) output.u8(48);
	}

	protected readRows(rows: number, input: ByteReader): Column {
		const count = Math.min(rows, input.remaining);
		input.position += count;
		return new ColumnNothing(count);
	}

	#fail(): never {
		throw new DbError("NOT_IMPLEMENTED", "Serialization is not implemented for type nothing");
	}

	writeBinary(): void {
		this.#fail();
	}

	readBinary(): void {
		this.#fail();
	}

	writeText(): void {
		this.#fail();
	}

	parse(): boolean {
		return this.#fail();
	}
}

/** Types that exist only while a query runs. */
export class NoSerialization extends BaseSerialization {
	#fail(): never {
		throw new DbError("NOT_IMPLEMENTED", `Serialization is not implemented for type ${this.type.name}`);
	}

	streams(): void {
		this.#fail();
	}

	writeBulk(): void {
		this.#fail();
	}

	readBulk(): Column {
		return this.#fail();
	}

	writeBinary(): void {
		this.#fail();
	}

	readBinary(): void {
		this.#fail();
	}

	writeText(): void {
		this.#fail();
	}

	parse(): boolean {
		return this.#fail();
	}
}

/** The text of a value in a string of its own. */
export function textOf(
	serialization: { writeText: BaseSerialization["writeText"] },
	mode: TextMode,
	column: Column,
	row: number,
	settings: FormatSettings,
): string {
	const output = new ByteWriter(64);
	serialization.writeText(mode, column, row, output, settings);
	return output.toString();
}
