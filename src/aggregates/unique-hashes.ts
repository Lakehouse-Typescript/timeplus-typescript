/** What the functions that count unique values keep of the values of a row. */
import type { Column, ColumnArray, ColumnFixedString, ColumnString, ColumnTuple, ColumnVector, ColumnWide } from "../columns/index.ts";
import { cityHash64Into, hash128to64, high, intHash64Words, SipHash, sipHash128Into, updateSipHash } from "../common/hash/index.ts";
import type { ArrayType, DataType, TupleType } from "../types/index.ts";
import { numericWidth } from "./numbers.ts";

/** Which kind of hash the arguments get. */
export type Shape =
	| { readonly kind: "number"; readonly width: number; readonly float: boolean; readonly signed: boolean }
	| { readonly kind: "uuid" }
	| { readonly kind: "text" }
	/** Several values, or one of another type. `sip` if they do not lie in memory in one piece. */
	| { readonly kind: "row"; readonly sip: boolean; readonly tuple: boolean };

/** Bytes that hold the value of one row and nothing else, so that they can be hashed as they are. */
export function isInOnePiece(type: DataType): boolean {
	switch (type.id) {
		case "string":
		case "fixed_string":
		case "ipv6":
		case "uuid":
		case "low_cardinality":
			return true;
		case "array":
			return isStoredAsNumber((type as ArrayType).nested);
		default:
			return isStoredAsNumber(type);
	}
}

const numberIds = /^(ipv4|date|date32|datetime|datetime64|decimal\d*|interval.*)$/;

function isStoredAsNumber(type: DataType): boolean {
	return numericWidth(type) > 0 || numberIds.test(type.id);
}

export function shapeOf(types: readonly DataType[]): Shape {
	const [type] = types as [DataType];
	const tuple = types.length === 1 && type.id === "tuple";
	if (types.length === 1) {
		const width = type.id === "date" ? 2 : type.id === "date32" || type.id === "datetime" ? 4 : numericWidth(type);
		if (width > 0) return { kind: "number", width, float: type.id.startsWith("float"), signed: /^(int|date32|enum)/.test(type.id) };
		if (type.id === "string" || type.id === "fixed_string") return { kind: "text" };
		if (type.id === "uuid") return { kind: "uuid" };
	}
	return { kind: "row", tuple, sip: !(tuple ? (type as TupleType).elements : types).every(isInOnePiece) };
}

/** Numbers with up to 64 bits as two words for each row, filled up with the sign or with zeros. */
export function numberWords(column: Column, withSign: boolean): Int32Array {
	const { data } = column as ColumnVector;
	const width = data.BYTES_PER_ELEMENT;
	if (width === 8) return new Int32Array(data.buffer, data.byteOffset, data.length * 2);
	const values = data instanceof Float32Array ? new Int32Array(data.buffer, data.byteOffset, data.length) : (data as Int32Array);
	const words = new Int32Array(values.length * 2);
	if (withSign && !(data instanceof Float32Array)) {
		for (let i = 0; i < values.length; i++) {
			const value = values[i]!;
			words[2 * i] = value;
			if (value < 0) words[2 * i + 1] = -1;
		}
	} else {
		const mask = width === 1 ? 0xff : width === 2 ? 0xffff : -1;
		for (let i = 0; i < values.length; i++) words[2 * i] = values[i]! & mask;
	}
	return words;
}

/** The words of numbers with 128 or 256 bits and of UUIDs. */
export function wideWords(column: Column): Int32Array {
	const { data } = column as ColumnWide;
	return new Int32Array(data.buffer, data.byteOffset, data.length * 2);
}

/** `DefaultHash64` of numbers with more than 64 bits, two words for each row. */
export function wideHashes(column: Column): Int32Array {
	const words = wideWords(column);
	const { size } = column;
	const step = words.length / Math.max(size, 1);
	const hashes = new Int32Array(2 * size);
	for (let row = 0, at = 0; row < size; row++, at += step) {
		let low = words[at]! ^ words[at + 2]!;
		let top = words[at + 1]! ^ words[at + 3]!;
		if (step === 8) {
			// the last of the four parts is lost in Proton
			low ^= words[at + 4]!;
			top ^= words[at + 5]!;
		}
		hashes[2 * row] = intHash64Words(low, top);
		hashes[2 * row + 1] = high;
	}
	return hashes;
}

/** SipHash with 64 bits of numbers with 128 or 256 bits. */
export function wideSipHashes(column: Column): Int32Array {
	const words = wideWords(column);
	const { size } = column;
	const step = words.length / Math.max(size, 1);
	const hashes = new Int32Array(2 * size);
	const hash = new SipHash();
	for (let row = 0, at = 0; row < size; row++) {
		hash.reset();
		for (let i = 0; i < step; i += 2, at += 2) hash.updateWords(words[at]!, words[at + 1]!);
		hash.finish64(hashes, 2 * row);
	}
	return hashes;
}

interface PlainRows {
	readonly bytes: Uint8Array;
	/** Without them, each row has `width` bytes. */
	readonly offsets?: Uint32Array;
	readonly width: number;
}

function plainRowsOf(column: Column): PlainRows {
	switch (column.kind) {
		case "string": {
			const { chars, offsets } = column as ColumnString;
			return { bytes: chars, offsets, width: 1 };
		}
		case "fixed_string": {
			const { chars, width } = column as ColumnFixedString;
			return { bytes: chars, width };
		}
		case "array": {
			const { offsets, data } = column as ColumnArray;
			const { bytes, width } = plainRowsOf(data);
			return { bytes, offsets, width };
		}
		default: {
			const { data } = column as ColumnVector;
			const { size } = column;
			return {
				bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
				width: size === 0 ? 1 : data.byteLength / size,
			};
		}
	}
}

/** CityHash64 of the bytes of each row, two words for each. */
export function cityHashes(column: Column): Int32Array {
	const { bytes, offsets, width } = plainRowsOf(column);
	const { size } = column;
	const hashes = new Int32Array(2 * size);
	for (let row = 0; row < size; row++) {
		const start = offsets ? offsets[row]! : row;
		const end = offsets ? offsets[row + 1]! : row + 1;
		cityHash64Into(bytes, start * width, end * width, hashes, 2 * row);
	}
	return hashes;
}

/** SipHash with 128 bits of strings, four words for each row. */
export function textSipHashes(column: Column): Int32Array {
	const { bytes, offsets, width } = plainRowsOf(column);
	const { size } = column;
	const hashes = new Int32Array(4 * size);
	for (let row = 0; row < size; row++) {
		const start = offsets ? offsets[row]! : row;
		const end = offsets ? offsets[row + 1]! : row + 1;
		sipHash128Into(bytes, start * width, end * width, hashes, 4 * row);
	}
	return hashes;
}

/** SipHash with 128 bits of whole rows, four words for each. */
export function rowSipHashes(columns: readonly Column[], types: readonly DataType[], size: number): Int32Array {
	const hashes = new Int32Array(4 * size);
	const hash = new SipHash();
	for (let row = 0; row < size; row++) {
		hash.reset();
		for (let i = 0; i < columns.length; i++) updateSipHash(columns[i]!, row, hash, types[i]);
		hash.finish128(hashes, 4 * row);
	}
	return hashes;
}

/** The columns and types that a function with several arguments, or with a tuple, sees. */
function partsOf(args: readonly Column[], types: readonly DataType[], tuple: boolean): readonly [readonly Column[], readonly DataType[]] {
	return tuple ? [(args[0] as ColumnTuple).elements, (types[0] as TupleType).elements] : [args, types];
}

/** The hashes of whole rows with 64 bits (two words) for the functions that only estimate. */
export function rowHashes(args: readonly Column[], types: readonly DataType[], shape: Shape & { kind: "row" }): Int32Array {
	const { size } = args[0]!;
	const [columns, parts] = partsOf(args, types, shape.tuple);
	if (shape.sip) {
		const wide = rowSipHashes(columns, parts, size);
		const hashes = new Int32Array(2 * size);
		for (let row = 0; row < size; row++) {
			hashes[2 * row] = wide[4 * row]!;
			hashes[2 * row + 1] = wide[4 * row + 1]!;
		}
		return hashes;
	}
	const hashes = cityHashes(columns[0]!);
	for (let i = 1; i < columns.length; i++) {
		const next = cityHashes(columns[i]!);
		for (let at = 0; at < hashes.length; at += 2) {
			hashes[at] = hash128to64(next[at]!, next[at + 1]!, hashes[at]!, hashes[at + 1]!);
			hashes[at + 1] = high;
		}
	}
	return hashes;
}

/** The hashes of whole rows with 128 bits (four words) for `unique_exact`. */
export function exactRowHashes(args: readonly Column[], types: readonly DataType[], shape: Shape & { kind: "row" }): Int32Array {
	const [columns, parts] = partsOf(args, types, shape.tuple);
	return rowSipHashes(columns, parts, args[0]!.size);
}

/** What the functions that estimate hash further: the value of a number, or a hash with 64 bits. */
export function valueWords(args: readonly Column[], types: readonly DataType[], shape: Shape): Int32Array {
	const column = args[0]!;
	switch (shape.kind) {
		case "number":
			return shape.width > 8 ? wideHashes(column) : numberWords(column, true);
		case "uuid":
			return wideHashes(column);
		case "text":
			return cityHashes(column);
		case "row":
			return rowHashes(args, types, shape);
	}
}
