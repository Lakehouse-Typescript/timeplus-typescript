import type { Header, NameAndType } from "../common/block.ts";
import type { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { inferJson, type JsonInference } from "../serialization/infer-type.ts";
import { skipJsonField } from "../serialization/read-field.ts";
import { expectByte, readJsonString, skipSpaces, tryByte } from "../serialization/read-text.ts";
import { parseType } from "../types/index.ts";
import type { FoundType } from "./schema-reader.ts";

/** The brackets, names and metadata of JSON documents. */

export const comma = 44;
export const semicolon = 59;
const colon = 58;
const quote = 34;
const backslash = 92;
const openBracket = 91;
const closeBracket = 93;
const openBrace = 123;
const closeBrace = 125;

function expectWithSpaces(input: ByteReader, byte: number): void {
	skipSpaces(input);
	expectByte(input, byte);
	skipSpaces(input);
}

function tryWithSpaces(input: ByteReader, byte: number): boolean {
	skipSpaces(input);
	if (!tryByte(input, byte)) return false;
	skipSpaces(input);
	return true;
}

export const expectComma = (input: ByteReader): void => expectWithSpaces(input, comma);
export const expectColon = (input: ByteReader): void => expectWithSpaces(input, colon);
export const expectArrayStart = (input: ByteReader): void => expectWithSpaces(input, openBracket);
export const expectArrayEnd = (input: ByteReader): void => expectWithSpaces(input, closeBracket);
export const expectObjectStart = (input: ByteReader): void => expectWithSpaces(input, openBrace);
export const expectObjectEnd = (input: ByteReader): void => expectWithSpaces(input, closeBrace);
export const tryArrayStart = (input: ByteReader): boolean => tryWithSpaces(input, openBracket);
export const tryArrayEnd = (input: ByteReader): boolean => tryWithSpaces(input, closeBracket);
export const tryObjectEnd = (input: ByteReader): boolean => tryWithSpaces(input, closeBrace);

export function readFieldName(input: ByteReader, settings: FormatSettings): string {
	skipSpaces(input);
	const name = readJsonString(input, settings.json)!.toString();
	expectColon(input);
	return name;
}

function readNameAndText(input: ByteReader, settings: FormatSettings): [name: string, value: string] {
	const name = readFieldName(input, settings);
	const value = readJsonString(input, settings.json)!.toString();
	skipSpaces(input);
	return [name, value];
}

function readNameAndType(input: ByteReader, settings: FormatSettings): NameAndType {
	expectObjectStart(input);
	const [firstName, first] = readNameAndText(input, settings);
	expectComma(input);
	const [secondName, second] = readNameAndText(input, settings);
	let column: NameAndType;
	if (firstName === "name" && secondName === "type") column = { name: first, type: parseType(second) };
	else if (firstName === "type" && secondName === "name") column = { name: second, type: parseType(first) };
	else {
		throw new DbError(
			"INCORRECT_DATA",
			`Expected two fields "name" and "type" with column name and type, found fields "${firstName}" and "${secondName}"`,
		);
	}
	expectObjectEnd(input);
	return column;
}

/** Reads the field `meta` with the names and types of the columns. */
export function readMetadata(input: ByteReader, settings: FormatSettings): Header {
	const name = readFieldName(input, settings);
	if (name !== "meta") {
		throw new DbError("INCORRECT_DATA", `Expected field "meta" with columns names and types, found field ${name}`);
	}
	expectArrayStart(input);
	const columns: NameAndType[] = [];
	while (!tryArrayEnd(input)) {
		if (columns.length > 0) expectComma(input);
		columns.push(readNameAndType(input, settings));
	}
	return columns;
}

export function readAndCheckMetadata(input: ByteReader, header: Header, settings: FormatSettings): Header {
	const columns = readMetadata(input, settings);
	for (const { name, type } of columns) {
		const expected = header.find((column) => column.name === name);
		if (expected && !type.equals(expected.type)) {
			throw new DbError(
				"INCORRECT_DATA",
				`Type ${type.name} of column '${name}' from metadata is not the same as type in header ${expected.type.name}`,
			);
		}
	}
	return columns;
}

/** Goes to the value of a field; gives false at the end of the object. Values of other fields are not expected before it. */
export function skipToField(input: ByteReader, name: string, settings: FormatSettings): boolean {
	while (!tryObjectEnd(input)) if (readFieldName(input, settings) === name) return true;
	return false;
}

export function skipRestOfObject(input: ByteReader, settings: FormatSettings): void {
	while (!tryObjectEnd(input)) {
		expectComma(input);
		const name = readFieldName(input, settings);
		skipSpaces(input);
		skipJsonField(input, name, settings.json);
	}
}

/** Reads an object and finds the types of its fields. */
export function inferObject(input: ByteReader, settings: FormatSettings, info: JsonInference): { name: string; type: FoundType }[] {
	skipSpaces(input);
	expectByte(input, openBrace);
	const fields: { name: string; type: FoundType }[] = [];
	while (!input.atEnd && input.peek() !== closeBrace) {
		if (fields.length > 0) expectComma(input);
		const name = readFieldName(input, settings);
		fields.push({ name, type: inferJson(input, settings, info) });
	}
	if (input.atEnd) throw new DbError("INCORRECT_DATA", "Unexpected EOF while reading JSON object");
	expectByte(input, closeBrace);
	return fields;
}

/** Reads an array and finds the types of its elements. */
export function inferArray(input: ByteReader, settings: FormatSettings, info: JsonInference): FoundType[] {
	skipSpaces(input);
	expectByte(input, openBracket);
	const found: FoundType[] = [];
	while (!input.atEnd && input.peek() !== closeBracket) {
		if (found.length > 0) expectComma(input);
		found.push(inferJson(input, settings, info));
	}
	if (input.atEnd) throw new DbError("INCORRECT_DATA", "Unexpected EOF while reading JSON array");
	expectByte(input, closeBracket);
	return found;
}

/** Finds the first place behind which all brackets of a kind are closed. Text in quotes does not count. Gives -1 if there is none before the end. */
export function endOfBrackets(bytes: Uint8Array, start: number, end: number, isArray: boolean): number {
	const open = isArray ? openBracket : openBrace;
	const close = isArray ? closeBracket : closeBrace;
	let balance = 0;
	let at = start;
	while (at < end) {
		const byte = bytes[at]!;
		if (byte === quote) {
			at++;
			while (at < end && bytes[at] !== quote) at += bytes[at] === backslash ? 2 : 1;
			if (at >= end) return -1;
			// Outside of all brackets Proton stops behind text in quotes.
			if (balance === 0) return at + 1;
		} else if (byte === open) balance++;
		else if (byte === close) {
			balance--;
			if (balance === 0) return at + 1;
		} else if (byte === backslash) at++;
		at++;
	}
	return -1;
}

/** Goes behind the row that is being read, after an error in it. */
export function skipRowInBrackets(input: ByteReader, isArray: boolean): void {
	const end = endOfBrackets(input.bytes, input.position, input.end, isArray);
	if (end < 0) {
		input.position = input.end;
		throw new DbError("INCORRECT_DATA", "Unexpected eof");
	}
	input.position = end;
}
