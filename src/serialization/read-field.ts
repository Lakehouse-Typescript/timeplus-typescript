import { stringToBytes } from "../common/bstr.ts";
import type { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { FormatSettings } from "./format-settings.ts";
import { readFloat } from "./read-number.ts";
import {
	isDigit,
	matchAnyCase,
	nextBytes,
	notExpected,
	type Piece,
	pieceOf,
	readJsonString,
	takeByte,
	takeText,
	tryByte,
} from "./read-text.ts";

type JsonSettings = FormatSettings["json"];

/** Skips one value of JSON. */
export function skipJsonField(input: ByteReader, name: string, settings: JsonSettings, strict = true): boolean {
	const fail = (message: string): boolean => {
		if (strict) throw new DbError("INCORRECT_DATA", message);
		return false;
	};
	if (input.atEnd) return fail(`Unexpected EOF for key '${name}'`);
	const byte = input.peek();
	if (byte === 34) return readJsonString(input, settings, strict) !== undefined;
	if (isDigit(byte) || byte === 45 || byte === 43 || byte === 46) {
		if (byte === 43) input.position++;
		return readFloat(input, false, false) !== undefined || fail(`Expected a number field for key '${name}'`);
	}
	if (byte === 110) return takeText(input, "null", strict);
	if (byte === 116) return takeText(input, "true", strict);
	if (byte === 102) return takeText(input, "false", strict);
	if (byte === 91) {
		input.position++;
		input.skipWhitespace();
		if (tryByte(input, 93)) return true;
		for (;;) {
			if (!skipJsonField(input, name, settings, strict)) return false;
			input.skipWhitespace();
			if (tryByte(input, 44)) input.skipWhitespace();
			else if (tryByte(input, 93)) return true;
			else return fail(`Unexpected symbol for key '${name}'`);
		}
	}
	if (byte === 123) {
		input.position++;
		input.skipWhitespace();
		while (!input.atEnd && input.peek() !== 125) {
			if (input.peek() !== 34) return fail(`Unexpected symbol for key '${name}'`);
			if (!readJsonString(input, settings, strict)) return false;
			input.skipWhitespace();
			if (!tryByte(input, 58)) return fail(`Unexpected symbol for key '${name}'`);
			input.skipWhitespace();
			if (!skipJsonField(input, name, settings, strict)) return false;
			input.skipWhitespace();
			if (tryByte(input, 44)) input.skipWhitespace();
		}
		if (input.atEnd) return fail(`Unexpected EOF for key '${name}'`);
		input.position++;
		return true;
	}
	return fail(
		`Cannot read JSON field here: '${nextBytes(input, 10)}'. Unexpected symbol '${nextBytes(input, 1)}'${name === "" ? "" : ` for key ${name}`}`,
	);
}

/** One value of JSON as text. */
export function readJsonField(input: ByteReader, settings: JsonSettings, strict = true): Piece | undefined {
	const start = input.position;
	if (!skipJsonField(input, "json_field", settings, strict)) return undefined;
	return pieceOf(input.bytes, start, input.position);
}

/** Skips text in single quotes with its quotes. */
function skipQuotedText(input: ByteReader, strict: boolean): boolean {
	if (!takeByte(input, 39, strict)) return false;
	const { bytes, end } = input;
	while (input.position < end && bytes[input.position] !== 39) input.position += bytes[input.position] === 92 ? 2 : 1;
	if (input.position >= end) {
		input.position = end;
		return false;
	}
	input.position++;
	return true;
}

/** One value as in SQL, as text. Words come back in the case in which SQL has them. */
export function readQuotedField(input: ByteReader, strict = true): Piece | undefined {
	const start = input.position;
	if (input.atEnd) return strict ? pieceOf(input.bytes, start, start) : undefined;
	const byte = input.peek();
	const done = (ok: boolean) => (ok || strict ? pieceOf(input.bytes, start, input.position) : undefined);
	const word = (text: string) => pieceOf(stringToBytes(text), 0, text.length);
	if (byte === 39) return done(skipQuotedText(input, strict));
	if (byte === 91 || byte === 40 || byte === 123) {
		const close = byte === 40 ? 41 : byte + 2;
		let balance = 0;
		while (!input.atEnd) {
			const next = input.peek();
			if (next === 39) {
				if (!skipQuotedText(input, strict) && !strict) return undefined;
				continue;
			}
			input.position++;
			if (next === byte) balance++;
			else if (next === close && --balance === 0) return done(true);
		}
		return done(false);
	}
	const rest = (text: string): boolean => matchAnyCase(input, text) || (strict && notExpected(text, input));
	switch (byte | 32) {
		case 110:
			input.position++;
			if (matchAnyCase(input, "u")) return rest("ll") ? word("NULL") : undefined;
			return rest("an") ? word("NaN") : undefined;
		case 116:
			input.position++;
			return rest("rue") ? word("true") : undefined;
		case 102:
			input.position++;
			return rest("alse") ? word("false") : undefined;
		default:
			return readFloat(input, false, false) !== undefined ? pieceOf(input.bytes, start, input.position) : undefined;
	}
}

/** Escaped text up to the next tab or line end with its escapes. */
export function readTsvField(input: ByteReader): Piece {
	const { bytes, end } = input;
	const start = input.position;
	let at = start;
	while (at < end && bytes[at] !== 9 && bytes[at] !== 10) at += bytes[at] === 92 ? 2 : 1;
	input.position = Math.min(at, end);
	return pieceOf(bytes, start, input.position);
}
