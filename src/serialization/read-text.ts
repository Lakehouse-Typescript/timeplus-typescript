import { bytesToString } from "../common/bstr.ts";
import { type ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { FormatSettings } from "./format-settings.ts";

type CsvSettings = FormatSettings["csv"];
type JsonSettings = FormatSettings["json"];

export interface PieceOfBytes {
	readonly bytes: Uint8Array;
	readonly start: number;
	readonly end: number;
}

/** Bytes that were read, either a part of the input or, if there were escapes, of memory that the next read uses again. */
export class Piece {
	bytes: Uint8Array = new Uint8Array(0);
	start = 0;
	end = 0;

	set(bytes: Uint8Array, start: number, end: number): this {
		this.bytes = bytes;
		this.start = start;
		this.end = end;
		return this;
	}

	get length(): number {
		return this.end - this.start;
	}

	toString(): string {
		return bytesToString(this.bytes, this.start, this.end);
	}
}

/** Bytes from this many on are not kept longer than they are needed. */
const LARGE = 1 << 20;
const nothing = new Uint8Array(0);

/** The piece that was read last. It lets go of a large block when the work that runs now has ended. */
class LastPiece extends Piece {
	#letsGo = false;

	override set(bytes: Uint8Array, start: number, end: number): this {
		if (bytes.length >= LARGE && !this.#letsGo) {
			this.#letsGo = true;
			setTimeout(() => {
				this.#letsGo = false;
				this.set(nothing, 0, 0);
			}, 0);
		}
		return super.set(bytes, start, end);
	}
}

/** What the functions below give back. Its content is valid until the next call. */
const piece = new LastPiece();

export function pieceOf(bytes: Uint8Array, start: number, end: number): Piece {
	return piece.set(bytes, start, end);
}

const decoded = new ByteWriter(1024);

/** The next bytes of the input, for messages. Proton shows only those that are in its buffer. */
export function nextBytes({ bytes, position, end, buffers }: ByteReader, count: number): string {
	const inBuffer = buffers ? buffers.size - ((buffers.start + position) % buffers.size) : count;
	return bytesToString(bytes, position, Math.min(end, position + Math.min(count, inBuffer)));
}

export function endOfInput(): never {
	throw new DbError("ATTEMPT_TO_READ_AFTER_EOF", "Attempt to read after eof");
}

/** Text in quotes with escapes, for messages. */
export function quoted(text: string): string {
	const codes: Record<string, string> = { "\b": "b", "\f": "f", "\n": "n", "\r": "r", "\t": "t", "\0": "0" };
	return `'${text.replace(/[\b\f\n\r\t\0\\']/g, (char) => `\\${codes[char] ?? char}`)}'`;
}

export function notExpected(text: string, input: ByteReader): never {
	const rest = input.atEnd ? " at end of stream." : ` before: ${quoted(nextBytes(input, 160))}`;
	throw new DbError("CANNOT_PARSE_INPUT_ASSERTION_FAILED", `Cannot parse input: expected ${quoted(text)}${rest}`);
}

/** Takes one character, given by its code, or throws. */
export function expectByte(input: ByteReader, byte: number): void {
	if (input.position < input.end && input.bytes[input.position] === byte) input.position++;
	else notExpected(String.fromCharCode(byte), input);
}

export function tryByte(input: ByteReader, byte: number): boolean {
	if (input.position >= input.end || input.bytes[input.position] !== byte) return false;
	input.position++;
	return true;
}

/** Takes one character; without it throws if `strict`, or else gives false. */
export function takeByte(input: ByteReader, byte: number, strict: boolean): boolean {
	if (tryByte(input, byte)) return true;
	if (strict) notExpected(String.fromCharCode(byte), input);
	return false;
}

/** Takes as many characters of `text` as the input has, and gives whether that was all of it. */
export function matchText(input: ByteReader, text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		if (input.position >= input.end || input.bytes[input.position] !== text.charCodeAt(i)) return false;
		input.position++;
	}
	return true;
}

/** Like {@link matchText} in any case; `text` is in lower case. */
export function matchAnyCase(input: ByteReader, text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		if (input.position >= input.end) return false;
		const byte = input.bytes[input.position]!;
		if ((byte >= 65 && byte <= 90 ? byte + 32 : byte) !== text.charCodeAt(i)) return false;
		input.position++;
	}
	return true;
}

export function takeText(input: ByteReader, text: string, strict: boolean): boolean {
	if (matchText(input, text)) return true;
	if (strict) notExpected(text, input);
	return false;
}

export function isDigit(byte: number): boolean {
	return byte >= 48 && byte <= 57;
}

export function skipSpaces(input: ByteReader): void {
	input.skipWhitespace();
}

/** Skips spaces, but no line ends. */
export function skipSpacesInLine(input: ByteReader): void {
	const { bytes, end } = input;
	while (input.position < end) {
		const byte = bytes[input.position]!;
		if (byte !== 32 && byte !== 9 && byte !== 11 && byte !== 12) break;
		input.position++;
	}
}

export function skipByteOrderMark(input: ByteReader): void {
	const { bytes, position } = input;
	if (input.remaining > 3 && bytes[position] === 0xef && bytes[position + 1] === 0xbb && bytes[position + 2] === 0xbf) input.position += 3;
}

export function skipLine(input: ByteReader): void {
	const at = input.bytes.indexOf(10, input.position);
	input.position = at < 0 || at >= input.end ? input.end : at + 1;
}

/** All that is left. */
export function readRest(input: ByteReader): Piece {
	piece.set(input.bytes, input.position, input.end);
	input.position = input.end;
	return piece;
}

/** Text up to the next tab or line end, without looking at escapes. */
export function readUntilTab(input: ByteReader): Piece {
	const { bytes, end } = input;
	const start = input.position;
	let at = start;
	while (at < end && bytes[at] !== 9 && bytes[at] !== 10) at++;
	input.position = at;
	return piece.set(bytes, start, at);
}

export function readUntilLineEnd(input: ByteReader): Piece {
	const start = input.position;
	const found = input.bytes.indexOf(10, start);
	input.position = found < 0 || found > input.end ? input.end : found;
	return piece.set(input.bytes, start, input.position);
}

const invalidHex = 0xff;
const hexValues = new Uint8Array(256).fill(invalidHex);
for (let i = 0; i < 16; i++) {
	hexValues["0123456789abcdef".charCodeAt(i)] = i;
	hexValues["0123456789ABCDEF".charCodeAt(i)] = i;
}

/** The value of two hexadecimal digits; wrong digits count as 15 and more. */
export function hexByte(bytes: Uint8Array, at: number): number {
	return (hexValues[bytes[at]!]! * 16 + hexValues[bytes[at + 1]!]!) & 0xff;
}

/** What a character stands for behind a backslash. */
const meanings = new Uint8Array(256).map((_, byte) => byte);
for (const [char, meaning] of Object.entries({ a: 7, b: 8, e: 27, f: 12, n: 10, r: 13, t: 9, v: 11, "0": 0 })) {
	meanings[char.charCodeAt(0)] = meaning;
}
/** Characters that need no backslash in front if one stands there although it is not needed. */
const plainAfterBackslash = new Set([..."\\'\"`/="].map((char) => char.charCodeAt(0)));

/** Decodes the escape at the position of `input` into `target`. */
function readEscape(input: ByteReader, target: ByteWriter, strict: boolean): boolean {
	const fail = (): boolean => {
		if (strict) throw new DbError("CANNOT_PARSE_ESCAPE_SEQUENCE", "Cannot parse escape sequence");
		return false;
	};
	input.position++;
	if (input.position >= input.end) return fail();
	const byte = input.bytes[input.position++]!;
	if (byte === 120) {
		if (input.position + 2 > input.end) {
			input.position = input.end;
			return fail();
		}
		target.u8(hexByte(input.bytes, input.position));
		input.position += 2;
	} else if (byte !== 78) {
		const meaning = meanings[byte]!;
		if (meaning > 31 && !plainAfterBackslash.has(meaning)) target.u8(92);
		target.u8(meaning);
	}
	return true;
}

/** A value of TabSeparated: up to the next tab or line end, with escapes. */
export function readEscaped(input: ByteReader, crlf = false): Piece {
	const { bytes, end } = input;
	const start = input.position;
	let at = start;
	while (at < end) {
		const byte = bytes[at]!;
		if (byte === 9 || byte === 10 || byte === 92 || (crlf && byte === 13)) break;
		at++;
	}
	input.position = at;
	if (at === end || bytes[at] === 9 || bytes[at] === 10) return piece.set(bytes, start, at);
	decoded.clear();
	let from = start;
	for (;;) {
		if (at > from) decoded.append(bytes.subarray(from, at));
		if (at >= end) break;
		const byte = bytes[at]!;
		if (byte === 9 || byte === 10) break;
		if (byte === 92) {
			readEscape(input, decoded, true);
			at = input.position;
		} else {
			input.position = ++at;
			if (at >= end || bytes[at] === 10) break;
			decoded.u8(13);
		}
		from = at;
		while (at < end) {
			const next = bytes[at]!;
			if (next === 9 || next === 10 || next === 92 || (crlf && next === 13)) break;
			at++;
		}
		input.position = at;
	}
	return piece.set(decoded.bytes, 0, decoded.length);
}

/** Text in quotes of one kind with escapes. With `doubling`, two quotes inside stand for one. */
export function readQuotedBy(input: ByteReader, quote: number, doubling: boolean, strict: boolean): Piece | undefined {
	const { bytes, end } = input;
	if (input.position >= end || bytes[input.position] !== quote) {
		if (!strict) return undefined;
		const got = input.atEnd ? "EOF" : nextBytes(input, 1);
		throw new DbError(
			"CANNOT_PARSE_QUOTED_STRING",
			`Cannot parse quoted string: expected opening quote '${String.fromCharCode(quote)}', got '${got}'`,
		);
	}
	const start = ++input.position;
	let at = start;
	while (at < end && bytes[at] !== quote && bytes[at] !== 92) at++;
	if (at < end && bytes[at] === quote && !(doubling && bytes[at + 1] === quote && at + 1 < end)) {
		input.position = at + 1;
		return piece.set(bytes, start, at);
	}
	decoded.clear();
	let from = start;
	for (;;) {
		if (at > from) decoded.append(bytes.subarray(from, at));
		if (at >= end) break;
		if (bytes[at] === quote) {
			at++;
			if (!(doubling && at < end && bytes[at] === quote)) {
				input.position = at;
				return piece.set(decoded.bytes, 0, decoded.length);
			}
			decoded.u8(quote);
			at++;
		} else {
			input.position = at;
			if (!readEscape(input, decoded, strict)) return undefined;
			at = input.position;
		}
		from = at;
		while (at < end && bytes[at] !== quote && bytes[at] !== 92) at++;
	}
	input.position = end;
	if (!strict) return undefined;
	throw new DbError("CANNOT_PARSE_QUOTED_STRING", "Cannot parse quoted string: expected closing quote");
}

/** Text in single quotes as in SQL. */
export function readQuoted(input: ByteReader, strict = true, doubling = false): Piece | undefined {
	return readQuotedBy(input, 39, doubling, strict);
}

/** A value of CSV, in quotes or not. With `keepQuotes` they stay around it. */
export function readCsvString(input: ByteReader, settings: CsvSettings, keepQuotes = false, strict = true): Piece {
	const { bytes, end } = input;
	const start = input.position;
	if (start >= end) return piece.set(bytes, start, start);
	const { delimiter, customDelimiter } = settings;
	const first = bytes[start]!;
	if (customDelimiter === "" && first === delimiter) return piece.set(bytes, start, start);
	if ((first === 39 && settings.allowSingleQuotes) || (first === 34 && settings.allowDoubleQuotes)) {
		let at = start + 1;
		let from = at;
		let copied = false;
		for (;;) {
			let next = bytes.indexOf(first, at);
			if (next < 0 || next >= end) next = end;
			at = next;
			if (at < end && at + 1 < end && bytes[at + 1] === first) {
				if (!copied) {
					decoded.clear();
					if (keepQuotes) decoded.u8(first);
				}
				copied = true;
				// two quotes stand for one
				decoded.append(bytes.subarray(from, at));
				if (keepQuotes) decoded.u8(first);
				decoded.u8(first);
				at += 2;
				from = at;
				continue;
			}
			break;
		}
		const closed = at < end;
		input.position = closed ? at + 1 : end;
		if (!copied) return piece.set(bytes, keepQuotes ? start : from, keepQuotes && closed ? at + 1 : at);
		decoded.append(bytes.subarray(from, at));
		if (keepQuotes && closed) decoded.u8(first);
		return piece.set(decoded.bytes, 0, decoded.length);
	}
	if (customDelimiter !== "") {
		const code = customDelimiter.charCodeAt(0);
		for (let at = start; ; at++) {
			at = bytes.indexOf(code, at);
			if (at < 0 || at >= end) {
				input.position = end;
				if (strict)
					throw new DbError("INCORRECT_DATA", `Unexpected EOF while reading CSV string, expected custom delimiter "${customDelimiter}"`);
				return piece.set(bytes, start, end);
			}
			input.position = at;
			if (input.tryText(customDelimiter)) {
				input.position = at;
				return piece.set(bytes, start, at);
			}
		}
	}
	let at = start;
	for (;;) {
		while (at < end && bytes[at] !== delimiter && bytes[at] !== 13 && bytes[at] !== 10) at++;
		// a line may end with \r\n, but \r alone is a part of the value
		if (at < end && bytes[at] === 13 && !settings.allowCr) {
			if (at + 1 < end && bytes[at + 1] !== 10) {
				at++;
				continue;
			}
			input.position = at + 1;
		} else input.position = at;
		break;
	}
	let last = at;
	while (last > start && (bytes[last - 1] === 32 || bytes[last - 1] === 9)) last--;
	return piece.set(bytes, start, last);
}

function writeUtf8(target: ByteWriter, code: number): void {
	if (code <= 0x7f) target.u8(code);
	else if (code <= 0x7ff) {
		target.u8((code >> 6) | 0xc0);
		target.u8((code & 0x3f) | 0x80);
	} else if (code <= 0xffff) {
		target.u8((code >> 12) | 0xe0);
		target.u8(((code >> 6) & 0x3f) | 0x80);
		target.u8((code & 0x3f) | 0x80);
	} else {
		target.u8((code >> 18) | 0xf0);
		target.u8(((code >> 12) & 0x3f) | 0x80);
		target.u8(((code >> 6) & 0x3f) | 0x80);
		target.u8((code & 0x3f) | 0x80);
	}
}

const keepHint =
	"In JSON input formats you can disable setting input_format_json_throw_on_bad_escape_sequence to save bad escape sequences as is";

function hexWord(bytes: Uint8Array, at: number): number {
	let value = 0;
	for (let i = 0; i < 4; i++) value = value * 16 + hexValues[bytes[at + i]!]!;
	return value & 0xffff;
}

/** Takes up to four characters in front of a quote and gives them, for escapes that are kept as they are. */
function hexText(input: ByteReader): string {
	let text = "";
	while (text.length < 4 && !input.atEnd && input.peek() !== 34) text += String.fromCharCode(input.u8());
	return text;
}

/** Decodes `\uXXXX`, of which `\u` was taken, or keeps it if it is wrong and `keep` is set. */
function readUnicodeEscape(input: ByteReader, target: ByteWriter, keep: boolean, strict: boolean): boolean {
	const fail = (message: string): boolean => {
		if (strict) throw new DbError("CANNOT_PARSE_ESCAPE_SEQUENCE", message);
		return false;
	};
	const { bytes } = input;
	const at = input.position;
	if (keep) {
		const text = hexText(input);
		if (text.length < 4) {
			target.text(`\\u${text}`);
			return true;
		}
	} else if (input.remaining < 4) {
		return fail(`Cannot parse escape sequence: less than four bytes after \\u. ${keepHint}`);
	} else input.position += 4;
	const first = hexWord(bytes, at);
	if (first < 0xd800 || first > 0xdbff) {
		writeUtf8(target, first);
		return true;
	}
	const kept = `\\u${bytesToString(bytes, at, at + 4)}`;
	if (keep) {
		if (input.peek() !== 92) {
			target.text(kept);
			return true;
		}
		input.position++;
		if (input.peek() !== 117) {
			target.text(`${kept}\\`);
			return true;
		}
		input.position++;
	} else if (!matchText(input, "\\u")) {
		return fail(`Cannot parse escape sequence: missing second part of surrogate pair. ${keepHint}`);
	}
	const secondAt = input.position;
	if (keep) {
		const text = hexText(input);
		if (text.length < 4) {
			target.text(`${kept}\\u${text}`);
			return true;
		}
	} else if (input.remaining < 4) {
		return fail(`Cannot parse escape sequence: less than four bytes after \\u of second part of surrogate pair. ${keepHint}`);
	} else input.position += 4;
	const second = hexWord(bytes, secondAt);
	if (second >= 0xdc00 && second <= 0xdfff) writeUtf8(target, 0x10000 + (first - 0xd800) * 1024 + (second - 0xdc00));
	else if (keep) target.text(`${kept}\\u${bytesToString(bytes, secondAt, secondAt + 4)}`);
	else return fail(`Incorrect surrogate pair of unicode escape sequences in JSON. ${keepHint}`);
	return true;
}

const jsonMeanings: Record<number, number> = { 98: 8, 102: 12, 110: 10, 114: 13, 116: 9 };

function readJsonEscape(input: ByteReader, target: ByteWriter, keep: boolean, strict: boolean): boolean {
	input.position++;
	if (input.atEnd) {
		if (keep) return true;
		if (strict) throw new DbError("CANNOT_PARSE_ESCAPE_SEQUENCE", "Cannot parse escape sequence: unexpected eof");
		return false;
	}
	const byte = input.u8();
	if (byte === 117) return readUnicodeEscape(input, target, keep, strict);
	target.u8(jsonMeanings[byte] ?? byte);
	return true;
}

/** Text in double quotes as in JSON. */
export function readJsonString(input: ByteReader, settings: JsonSettings, strict = true): Piece | undefined {
	const { bytes, end } = input;
	if (input.position >= end || bytes[input.position] !== 34) {
		if (strict) throw new DbError("CANNOT_PARSE_QUOTED_STRING", "Cannot parse JSON string: expected opening quote");
		return undefined;
	}
	const start = ++input.position;
	let at = start;
	while (at < end && bytes[at] !== 34 && bytes[at] !== 92) at++;
	if (at < end && bytes[at] === 34) {
		input.position = at + 1;
		return piece.set(bytes, start, at);
	}
	decoded.clear();
	let from = start;
	while (at < end) {
		decoded.append(bytes.subarray(from, at));
		if (bytes[at] === 34) {
			input.position = at + 1;
			return piece.set(decoded.bytes, 0, decoded.length);
		}
		input.position = at;
		// a wrong escape ends the text without strict, but the reading goes on as Proton does
		readJsonEscape(input, decoded, !settings.throwOnBadEscape, strict);
		from = at = input.position;
		while (at < end && bytes[at] !== 34 && bytes[at] !== 92) at++;
	}
	input.position = end;
	if (strict) throw new DbError("CANNOT_PARSE_QUOTED_STRING", "Cannot parse JSON string: expected closing quote");
	return undefined;
}

/** A JSON object or array as text; looks only at brackets and quotes. `isDocument` is for values of the type json, whose errors have other texts. */
export function readJsonBrackets(input: ByteReader, open: number, strict: boolean, isDocument = false): Piece | undefined {
	const { bytes, end } = input;
	const close = open + 2;
	const start = input.position;
	if (start >= end || bytes[start] !== open) {
		const problem = isDocument ? "JSON object should start with '{{'" : "JSON object/array should start with corresponding opening bracket";
		if (strict) throw new DbError("INCORRECT_DATA", problem);
		return undefined;
	}
	let balance = 0;
	let inQuotes = false;
	for (let at = start; at < end; at++) {
		const byte = bytes[at]!;
		if (byte === 92) at++;
		else if (byte === 34) inQuotes = !inQuotes;
		else if (!inQuotes && (byte === open || byte === close)) {
			balance += byte === open ? 1 : -1;
			if (balance === 0) {
				input.position = at + 1;
				return piece.set(bytes, start, at + 1);
			}
		}
	}
	input.position = end;
	const problem = isDocument
		? "Unexpected EOF while reading JSON object"
		: "JSON object/array should have equal number of opening and closing brackets";
	if (strict) throw new DbError("INCORRECT_DATA", problem);
	return undefined;
}
