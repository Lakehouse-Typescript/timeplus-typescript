import type { Header } from "../common/block.ts";
import { stringToBytes } from "../common/bstr.ts";
import { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { skipJsonField } from "../serialization/read-field.ts";
import { expectByte, nextBytes, notExpected, readJsonString, skipByteOrderMark, skipSpaces, tryByte } from "../serialization/read-text.ts";
import { type DataType, isLowCardinality, isNullable } from "../types/index.ts";
import { FieldInput, FieldReader, type HeaderOptions } from "./field-input.ts";
import { type CellReader, type InputParams, RowInput } from "./input-format.ts";
import {
	comma,
	expectArrayEnd,
	expectArrayStart,
	expectColon,
	expectComma,
	expectObjectStart,
	readAndCheckMetadata,
	readFieldName,
	readMetadata,
	semicolon,
	skipRestOfObject,
	skipToField,
	tryArrayEnd,
	tryArrayStart,
	tryObjectEnd,
} from "./json-parts.ts";
import { verboseText } from "./template-string.ts";
import { skipEscapedLine } from "./tsv-input.ts";

const quote = 34;
const backslash = 92;
const openBracket = 91;
const closeBracket = 93;
const openBrace = 123;
const closeBrace = 125;

/** 1 for bytes that do not matter for the borders of rows. */
const isOrdinary = new Uint8Array(256).fill(1);
for (const byte of [quote, backslash, openBracket, closeBracket, openBrace, closeBrace]) isOrdinary[byte] = 0;

/**
 * Finds the start of the last row in brackets, so that the rows before it can be read, or the end of the last whole row if `isLive`.
 * Gives 0 if there are fewer than `least` before it.
 */
function lastRowStart(bytes: Uint8Array, end: number, isArray: boolean, least: number, isLive: boolean): number {
	const open = isArray ? openBracket : openBrace;
	const close = isArray ? closeBracket : closeBrace;
	let balance = 0;
	let rows = 0;
	let start = 0;
	let whole = 0;
	for (let at = 0; at < end; at++) {
		if (isOrdinary[bytes[at]!] === 1) continue;
		const byte = bytes[at]!;
		if (byte === quote) {
			at++;
			while (at < end && bytes[at] !== quote) at += bytes[at] === backslash ? 2 : 1;
		} else if (byte === open) {
			if (balance === 0) {
				rows++;
				start = at;
			}
			balance++;
		} else if (byte === close) {
			if (--balance === 0) whole = at + 1;
		} else if (byte === backslash) at++;
	}
	if (isLive) return rows >= least ? whole : 0;
	return rows > least ? start : 0;
}

export function findObjectsEnd(bytes: Uint8Array, end: number, _settings: FormatSettings, _isFirst: boolean, isLive = false): number {
	return lastRowStart(bytes, end, false, 1, isLive);
}

/** The first rows can have names and types, and are read together. */
export function findArraysEnd(bytes: Uint8Array, end: number, _settings: FormatSettings, least: number, isLive = false): number {
	return lastRowStart(bytes, end, true, Math.max(least, 1), isLive);
}

/** Reads one value of an object or array; gives false if the cell counts as missing. */
export function readJsonCell(input: ByteReader, cell: CellReader, settings: FormatSettings, inStrings: boolean): boolean {
	try {
		if (!inStrings) return cell.read("json", input, settings);
		const { bytes, start, end } = readJsonString(input, settings.json)!;
		return cell.read("plain", new ByteReader(bytes, start, end), settings);
	} catch (error) {
		if (error instanceof DbError) error.addMessage(`(while reading the value of key ${cell.name})`);
		throw error;
	}
}

const unknownField = -1;
/** An object whose fields are columns with a point in their names. */
const nestedField = -2;

/** Rows that are objects with the names of the columns. */
export class JsonEachRowInput extends RowInput {
	protected isInBrackets = false;
	protected hasEnded = false;
	readonly #inStrings: boolean;
	readonly #places = new Map<string, number>();
	readonly #names: readonly Uint8Array[];
	/** The columns of the last rows in the order in which they came, because the next rows will have the same. */
	readonly #order: number[] = [];
	protected readonly seen: Uint8Array;
	#prefix = "";

	constructor(header: Header, settings: FormatSettings, params: InputParams, inStrings = false) {
		super(header, settings, params);
		this.#inStrings = inStrings;
		this.seen = new Uint8Array(header.length);
		this.#names = header.map(({ name }) => stringToBytes(name));
		for (const [i, { name }] of header.entries()) {
			this.#places.set(name, i);
			if (!settings.importNestedJson) continue;
			for (let at = name.indexOf("."); at > 0 && at + 1 < name.length; at = name.indexOf(".", at + 1)) {
				if (name[at + 1] === "." || name[at - 1] === ".") break;
				this.#places.set(name.slice(0, at), nestedField);
			}
		}
	}

	protected override get canSync(): boolean {
		return true;
	}

	protected override syncAfterError(): void {
		skipEscapedLine(this.input);
	}

	protected override get isInPieces(): boolean {
		return super.isInPieces && !this.isInBrackets;
	}

	override reset(): void {
		super.reset();
		this.hasEnded = false;
		this.isInBrackets = false;
	}

	protected override readPrefix(): void {
		skipByteOrderMark(this.input);
		this.isInBrackets = tryArrayStart(this.input);
	}

	protected override readSuffix(): void {
		const { input } = this;
		skipSpaces(input);
		if (this.isInBrackets) expectArrayEnd(input);
		if (tryByte(input, semicolon)) skipSpaces(input);
		if (!input.atEnd) notExpected("eof", input);
	}

	protected atEnd(isFirst: boolean): boolean {
		const { input } = this;
		const next = input.peek();
		if (!isFirst && next === comma) input.position++;
		else if (next === (this.isInBrackets ? closeBracket : semicolon)) {
			this.hasEnded = true;
			return true;
		}
		skipSpaces(input);
		return input.atEnd;
	}

	/** Reads what stands before the object. */
	protected startRow(): void {}
	/** Called when the object was read; can fill cells that were not in it. */
	protected endRow(): void {}

	protected readRow(): boolean {
		if (this.hasEnded) return false;
		skipSpaces(this.input);
		if (this.atEnd(this.totalRows === 1)) return false;
		const { seen, cells } = this;
		seen.fill(0);
		this.#prefix = "";
		this.startRow();
		this.#readObject();
		this.endRow();
		for (let i = 0; i < cells.length; i++) {
			if (seen[i] !== 0) continue;
			cells[i]!.builder.appendDefault();
			this.markMissing(i);
		}
		return true;
	}

	/** Looks if the next name is the one that stood in this place in the last row, and takes it. */
	#takeExpected(position: number): number {
		const column = this.#order[position];
		if (column === undefined || this.#prefix !== "") return unknownField;
		const name = this.#names[column]!;
		const { input } = this;
		const { bytes, end } = input;
		let at = input.position;
		if (at + name.length + 2 > end || bytes[at] !== quote) return unknownField;
		at++;
		for (let i = 0; i < name.length; i++) if (bytes[at + i] !== name[i]) return unknownField;
		at += name.length;
		if (bytes[at] !== quote) return unknownField;
		input.position = at + 1;
		return column;
	}

	#readObject(): void {
		const { input, cells, settings } = this;
		expectByte(input, openBrace);
		for (let position = 0; ; position++) {
			skipSpaces(input);
			if (input.atEnd) throw new DbError("CANNOT_READ_ALL_DATA", "Unexpected end of stream while parsing JSONEachRow format");
			if (tryByte(input, closeBrace)) return;
			if (position > 0) expectComma(input);
			let column = this.#takeExpected(position);
			let name = "";
			if (column < 0) {
				name = this.#prefix + readJsonString(input, settings.json)!.toString();
				column = this.#places.get(name) ?? unknownField;
				if (column >= 0 && this.#prefix === "") this.#order[position] = column;
			}
			expectColon(input);
			if (column >= 0) this.#readCell(cells[column]!, column);
			else if (column === nestedField) {
				this.#prefix = `${name}.`;
				this.#readObject();
				this.#prefix = "";
			} else {
				if (!settings.skipUnknownFields) {
					throw new DbError("INCORRECT_DATA", `Unknown field found while parsing JSONEachRow format: ${name}`);
				}
				skipJsonField(input, name, settings.json);
			}
		}
	}

	#readCell(cell: CellReader, column: number): void {
		if (this.seen[column] !== 0) {
			throw new DbError("INCORRECT_DATA", `Duplicate field found while parsing JSONEachRow format: ${cell.name}`);
		}
		this.seen[column] = 1;
		if (!readJsonCell(this.input, cell, this.settings, this.#inStrings)) this.markMissing(column);
	}
}

/** Reads the start of a document up to its rows, and gives the columns that it names. */
function readUpToData(input: ByteReader, header: Header, settings: FormatSettings): Header {
	skipByteOrderMark(input);
	expectObjectStart(input);
	const columns = settings.json.validateTypesFromMetadata ? readAndCheckMetadata(input, header, settings) : readMetadata(input, settings);
	expectComma(input);
	if (!skipToField(input, "data", settings)) throw new DbError("INCORRECT_DATA", 'Expected field "data" with table content');
	expectArrayStart(input);
	return columns;
}

/** One document with rows that are objects. */
export class JsonInput extends JsonEachRowInput {
	protected override readPrefix(): void {
		readUpToData(this.input, this.header, this.settings);
		this.isInBrackets = true;
	}

	protected override readSuffix(): void {
		expectArrayEnd(this.input);
		skipRestOfObject(this.input, this.settings);
	}
}

const isText = (type: DataType): boolean => type.id === "string" || type.id === "fixed_string";

/** An object whose fields are the rows. */
export class JsonObjectEachRowInput extends JsonEachRowInput {
	/** The column that gets the name of the row. */
	readonly #nameColumn: number;

	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		const { columnForObjectName: name } = settings.json;
		this.#nameColumn = name === "" ? -1 : header.findIndex((column) => column.name === name);
		if (name === "") return;
		if (this.#nameColumn < 0) {
			throw new DbError(
				"BAD_ARGUMENTS",
				`Column name '${name}' from setting format_json_object_each_row_column_for_object_name doesn't exists in header`,
			);
		}
		if (!isText(header[this.#nameColumn]!.type)) {
			throw new DbError("BAD_ARGUMENTS", `Column '${name}' from setting json_object_each_row_column_for_object_name must have String type`);
		}
	}

	protected override readPrefix(): void {
		expectObjectStart(this.input);
	}

	protected override atEnd(isFirst: boolean): boolean {
		const { input } = this;
		if (input.atEnd || tryObjectEnd(input)) {
			this.hasEnded = true;
			return true;
		}
		if (!isFirst) expectComma(input);
		return false;
	}

	protected override startRow(): void {
		const name = readFieldName(this.input, this.settings);
		if (this.#nameColumn < 0) return;
		this.cells[this.#nameColumn]!.builder.append(name);
		this.seen[this.#nameColumn] = 1;
	}
}

/** Objects that go into one column as a whole. */
abstract class JsonWholeInput extends JsonEachRowInput {
	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		if (header.length > 1) {
			throw new DbError(
				"BAD_ARGUMENTS",
				`This input format is only suitable for streams with a single column of type string or object but the number of columns is ${header.length}`,
			);
		}
	}

	protected abstract readWhole(input: ByteReader, cell: CellReader): void;

	protected override readRow(): boolean {
		if (this.hasEnded) return false;
		const { input } = this;
		skipSpaces(input);
		if (input.peek() === (this.isInBrackets ? closeBracket : semicolon)) {
			this.hasEnded = true;
			return false;
		}
		if (!input.atEnd) this.readWhole(input, this.cells[0]!);
		skipSpaces(input);
		if (tryByte(input, comma)) skipSpaces(input);
		return !input.atEnd;
	}
}

export class JsonAsStringInput extends JsonWholeInput {
	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		const { type } = header[0]!;
		const plain = isLowCardinality(type) ? type.nested : type;
		if ((isNullable(plain) ? plain.nested : plain).id !== "string") {
			throw new DbError(
				"BAD_ARGUMENTS",
				`This input format is only suitable for tables with a single column of type String but the column type is ${type.name}`,
			);
		}
	}

	protected readWhole(input: ByteReader, cell: CellReader): void {
		const { bytes, end, position: start } = input;
		if (bytes[start] !== openBrace) throw new DbError("INCORRECT_DATA", "JSON object must begin with '{'.");
		let balance = 1;
		let at = start + 1;
		while (balance > 0 && at < end) {
			const byte = bytes[at]!;
			if (byte === quote) {
				at++;
				while (at < end && bytes[at] !== quote) at += bytes[at] === backslash ? 2 : 1;
			} else if (byte === openBrace) balance++;
			else if (byte === closeBrace) balance--;
			else if (byte === backslash) at++;
			at++;
		}
		input.position = Math.min(at, end);
		if (balance > 0) throw new DbError("INCORRECT_DATA", "Unexpected end of file while parsing JSON object.");
		cell.serialization.readText("plain", new ByteReader(bytes, start, at), cell.builder, this.settings);
	}
}

export class JsonAsObjectInput extends JsonWholeInput {
	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		const { type } = header[0]!;
		if (type.id !== "json") {
			throw new DbError(
				"BAD_ARGUMENTS",
				`Input format JSONAsObject is only suitable for tables with a single column of type json but the column type is ${type.name}`,
			);
		}
	}

	protected readWhole(input: ByteReader, cell: CellReader): void {
		cell.serialization.readText("json", input, cell.builder, this.settings);
	}
}

/** Rows that are arrays. */
export class JsonArrayReader extends FieldReader {
	readonly #inStrings: boolean;
	/** All rows stand in one more pair of brackets. */
	#hasOuterBracket = false;

	constructor(settings: FormatSettings, inStrings: boolean) {
		super(settings);
		this.#inStrings = inStrings;
	}

	override reset(): void {
		this.#hasOuterBracket = false;
	}

	override startRow(): void {
		const { input } = this;
		expectArrayStart(input);
		if (!this.#hasOuterBracket && tryByte(input, openBracket)) this.#hasOuterBracket = true;
	}

	override betweenFields(): void {
		expectComma(this.input);
	}

	override endRow(): void {
		const { input } = this;
		expectArrayEnd(input);
		skipSpaces(input);
		if (this.#hasOuterBracket) tryByte(input, closeBracket);
		if (input.peek() === comma || input.peek() === semicolon) input.position++;
		skipSpaces(input);
	}

	override atEnd(): boolean {
		skipSpaces(this.input);
		return this.input.atEnd;
	}

	readNames(): string[] {
		const { input } = this;
		const names: string[] = [];
		this.startRow();
		do {
			skipSpaces(input);
			names.push(readJsonString(input, this.settings.json)!.toString());
			skipSpaces(input);
		} while (tryByte(input, comma));
		this.endRow();
		return names;
	}

	readTypes(): string[] {
		return this.readNames();
	}

	readField(cell: CellReader): boolean {
		skipSpaces(this.input);
		return readJsonCell(this.input, cell, this.settings, this.#inStrings);
	}

	skipField(): void {
		skipSpaces(this.input);
		skipJsonField(this.input, "skipped_field", this.settings.json);
	}

	override beforeExplaining(): void {
		this.#hasOuterBracket = false;
	}

	override explainRowStart(out: string[]): boolean {
		const { input } = this;
		skipSpaces(input);
		if (!tryByte(input, openBracket)) {
			out.push("ERROR: There is no '[' before the row.\n");
			return false;
		}
		skipSpaces(input);
		if (!this.#hasOuterBracket && tryByte(input, openBracket)) this.#hasOuterBracket = true;
		return true;
	}

	override explainBetweenFields(out: string[]): boolean {
		const { input } = this;
		skipSpaces(input);
		if (tryByte(input, comma)) {
			skipSpaces(input);
			return true;
		}
		if (input.peek() === closeBracket) {
			out.push(
				"ERROR: Closing parenthesis (']') found where comma is expected. It's like your file has less columns than expected.\n",
				"And if your file has the right number of columns, maybe it has unescaped quotes in values.\n",
			);
		} else out.push(`ERROR: There is no comma. ${verboseText(nextBytes(input, 1))} found instead.\n`);
		return false;
	}

	override explainRowEnd(out: string[]): boolean {
		const { input } = this;
		skipSpaces(input);
		if (input.atEnd) {
			out.push("ERROR: Unexpected end of file. ']' expected at the end of row.");
			return false;
		}
		if (!tryByte(input, closeBracket)) {
			const found = verboseText(nextBytes(input, 1));
			out.push(`ERROR: There is no closing parenthesis (']') at the end of the row. ${found} found instead.\n`);
			return false;
		}
		skipSpaces(input);
		if (input.peek() === comma || input.peek() === semicolon) input.position++;
		skipSpaces(input);
		return true;
	}

	override isGarbage(byte: number): boolean {
		return byte !== comma && byte !== closeBracket && byte !== 32 && byte !== 9;
	}
}

export class JsonCompactEachRowInput extends FieldInput {
	constructor(header: Header, settings: FormatSettings, params: InputParams, lines: HeaderOptions, inStrings: boolean) {
		super(header, settings, params, new JsonArrayReader(settings, inStrings), lines);
	}

	protected override get canSync(): boolean {
		return true;
	}

	protected override syncAfterError(): void {
		skipEscapedLine(this.input);
	}
}

class JsonCompactReader extends JsonArrayReader {
	override atEnd(): boolean {
		return tryArrayEnd(this.input);
	}
}

/** One document with rows that are arrays. */
export class JsonCompactInput extends FieldInput {
	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params, new JsonCompactReader(settings, false), { names: false, types: false });
	}

	protected override readPrefix(): void {
		const columns = readUpToData(this.input, this.header, this.settings);
		this.useNames(this.settings.json.validateTypesFromMetadata ? columns.map(({ name }) => name) : undefined);
	}

	protected override readSuffix(): void {
		skipRestOfObject(this.input, this.settings);
	}

	protected override get canSync(): boolean {
		return true;
	}

	protected override syncAfterError(): void {
		skipEscapedLine(this.input);
	}
}
