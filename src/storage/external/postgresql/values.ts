import { type ArrayBuilder, type Column, type ColumnArray, type ColumnBuilder, ColumnNullable } from "../../../columns/index.ts";
import { bytesToString } from "../../../common/bstr.ts";
import { ByteReader, ByteWriter } from "../../../common/bytes.ts";
import { readDateTime64Text } from "../../../common/date-text.ts";
import { DbError } from "../../../common/errors.ts";
import { TimeZone } from "../../../common/time-zone.ts";
import { serializationOf } from "../../../serialization/index.ts";
import { type ArrayType, type DataType, isArray, isDateTime64 } from "../../../types/index.ts";
import { appendText, plainFormat, plainType, type ReadValue, valueReader } from "../databases/values.ts";

/** Values as PostgreSQL writes and reads them: arrays in braces, and rows of `COPY`. */

const backslash = 92;
const tab = 9;
const quote = 34;
const open = 123;
const close = 125;
const comma = 44;

/** What stands for a letter behind a backslash. */
const controls: ReadonlyMap<number, number> = new Map(
	Object.entries({ b: 8, f: 12, n: 10, r: 13, t: 9, v: 11 }).map(([letter, byte]) => [letter.charCodeAt(0), byte]),
);

/** Keeps texts without their escapes until they are read. */
class Scratch {
	bytes = new Uint8Array(256);
	length = 0;

	/** Copies `[start, end)` and gives what follows backslashes as `meaning` says. */
	fill(source: Uint8Array, start: number, end: number, meaning?: ReadonlyMap<number, number>): void {
		if (this.bytes.length < end - start) this.bytes = new Uint8Array(2 * (end - start));
		let length = 0;
		for (let i = start; i < end; i++) {
			let byte = source[i]!;
			if (byte === backslash && i + 1 < end) {
				byte = source[++i]!;
				byte = meaning?.get(byte) ?? byte;
			}
			this.bytes[length++] = byte;
		}
		this.length = length;
	}
}

const [yes, no] = [116, 102];

/** `t` and `f` for columns that stand for booleans, and times whose zone does not matter. */
function readerFor(type: DataType): ReadValue {
	if (isDateTime64(type)) {
		const { scale } = type;
		const zone = TimeZone.get(type.timeZone);
		return (bytes, start, end, output) => output.append(readDateTime64Text(new ByteReader(bytes, start, end), scale, zone));
	}
	const read = valueReader(type);
	if (type.id !== "uint8") return read;
	return (bytes, start, end, output) => {
		if (end - start === 1 && (bytes[start] === yes || bytes[start] === no)) output.append(bytes[start] === yes ? 1 : 0);
		else read(bytes, start, end, output);
	};
}

class ArrayReader {
	readonly #dimensions: number;
	readonly #read: ReadValue;
	readonly #scratch = new Scratch();
	#bytes = new Uint8Array();
	#at = 0;
	#end = 0;

	constructor(type: DataType) {
		let dimensions = 0;
		let inner = type;
		for (; isArray(inner); inner = inner.nested) dimensions++;
		this.#dimensions = dimensions;
		this.#read = readerFor(plainType(inner));
	}

	read(bytes: Uint8Array, start: number, end: number, output: ColumnBuilder): void {
		this.#bytes = bytes as Uint8Array<ArrayBuffer>;
		this.#at = start;
		this.#end = end;
		// `[0:2]={…}` if the first element has another number than 1.
		if (bytes[start] === 91) this.#at = bytes.indexOf(61, start) + 1;
		this.#list(output as ArrayBuilder, 1);
	}

	#wrong(): never {
		throw new DbError("BAD_ARGUMENTS", `Malformed array of PostgreSQL: ${bytesToString(this.#bytes, 0, this.#end)}`);
	}

	/** The elements between two braces. */
	#list(output: ArrayBuilder, dimension: number): void {
		const bytes = this.#bytes;
		if (bytes[this.#at++] !== open) this.#wrong();
		if (bytes[this.#at] === close) this.#at++;
		else {
			for (;;) {
				if (this.#at >= this.#end) this.#wrong();
				if (bytes[this.#at] === open) {
					if (dimension === this.#dimensions) throw new DbError("BAD_ARGUMENTS", "Got more dimensions than expected");
					this.#list(output.data as ArrayBuilder, dimension + 1);
				} else if (dimension < this.#dimensions) {
					const problem = `Got less dimensions than expected. (${dimension} instead of ${this.#dimensions})`;
					throw new DbError("BAD_ARGUMENTS", problem);
				} else this.#element(output.data);
				const next = bytes[this.#at++];
				if (next === close) break;
				if (next !== comma) this.#wrong();
			}
		}
		output.commit();
	}

	#element(output: ColumnBuilder): void {
		const bytes = this.#bytes;
		const start = this.#at;
		if (bytes[start] !== quote) {
			let at = start;
			while (at < this.#end && bytes[at] !== comma && bytes[at] !== close) at++;
			this.#at = at;
			if (at - start === 4 && bytesToString(bytes, start, at) === "NULL") output.appendDefault();
			else appendText(this.#read, bytes, start, at, output);
			return;
		}
		let at = start + 1;
		let hasEscapes = false;
		for (; at < this.#end && bytes[at] !== quote; at++) {
			if (bytes[at] !== backslash) continue;
			hasEscapes = true;
			at++;
		}
		this.#at = at + 1;
		if (hasEscapes) {
			this.#scratch.fill(bytes, start + 1, at);
			appendText(this.#read, this.#scratch.bytes, 0, this.#scratch.length, output);
		} else appendText(this.#read, bytes, start + 1, at, output);
	}
}

/** How values of a type are read, which must not be nullable. */
export function postgresReader(type: DataType): ReadValue {
	if (!isArray(type)) return readerFor(type);
	const reader = new ArrayReader(type);
	return (bytes, start, end, output) => reader.read(bytes, start, end, output);
}

/** Finds the values in a line of `COPY`. */
export class LineReader {
	readonly #scratch = new Scratch();

	/** Calls back for each value; `bytes` is undefined for `NULL`. */
	read(line: Uint8Array, value: (index: number, bytes: Uint8Array | undefined, start: number, end: number) => void): void {
		const end = line[line.length - 1] === 10 ? line.length - 1 : line.length;
		for (let start = 0, index = 0; start <= end; index++) {
			let at = start;
			let hasEscapes = false;
			for (; at < end && line[at] !== tab; at++) if (line[at] === backslash) hasEscapes = true;
			if (!hasEscapes) value(index, line, start, at);
			else if (at - start === 2 && line[start] === backslash && line[start + 1] === 78) value(index, undefined, 0, 0);
			else {
				this.#scratch.fill(line, start, at, controls);
				value(index, this.#scratch.bytes, 0, this.#scratch.length);
			}
			start = at + 1;
		}
	}
}

const valuesOf = (column: Column): Column => (column instanceof ColumnNullable ? column.nested : column);

function textAt(type: DataType, column: Column, row: number): string {
	const output = new ByteWriter(64);
	serializationOf(plainType(type)).writeText("plain", valuesOf(column), row, output, plainFormat);
	return output.toString();
}

/** Elements are in quotes if they could be anything. */
function arrayText({ nested }: ArrayType, column: ColumnArray, row: number): string {
	const plain = plainType(nested);
	const isBare = plain.isNumber || plain.id === "uuid";
	const data = column.data.full();
	const parts: string[] = [];
	for (let i = column.offsets[row]!; i < column.offsets[row + 1]!; i++) {
		if (data.isNullAt(i)) parts.push("NULL");
		else if (isArray(nested)) parts.push(arrayText(nested, data as ColumnArray, i));
		else {
			const text = textAt(nested, data, i);
			parts.push(isBare ? text : `"${text.replace(/["\\]/g, "\\$&")}"`);
		}
	}
	return `{${parts.join(",")}}`;
}

/** A value as PostgreSQL reads it, or null. The column must not be a constant. */
export function valueText(type: DataType, column: Column, row: number): string | null {
	if (column.isNullAt(row)) return null;
	return isArray(type) ? arrayText(type, column as ColumnArray, row) : textAt(type, column, row);
}

const escapes: Readonly<Record<string, string>> = { "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r" };

/** The rows of a chunk as lines for `COPY … FROM STDIN`. */
export class LineWriter {
	readonly #types: readonly DataType[];
	readonly #serializations: readonly ReturnType<typeof serializationOf>[];
	readonly output = new ByteWriter(4096);

	constructor(types: readonly DataType[]) {
		this.#types = types;
		this.#serializations = types.map((type) => serializationOf(plainType(type)));
	}

	write(columns: readonly Column[], row: number): void {
		const { output } = this;
		for (let i = 0; i < columns.length; i++) {
			if (i > 0) output.u8(tab);
			const column = columns[i]!;
			const type = this.#types[i]!;
			if (column.isNullAt(row)) output.text("\\N");
			else if (isArray(type)) output.text(arrayText(type, column as ColumnArray, row).replace(/[\\\t\n\r]/g, (char) => escapes[char]!));
			else this.#serializations[i]!.writeText("escaped", valuesOf(column), row, output, plainFormat);
		}
		output.u8(10);
	}
}
