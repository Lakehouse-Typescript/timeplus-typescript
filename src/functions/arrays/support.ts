import {
	allocateVector,
	type Column,
	ColumnArray,
	ColumnConst,
	ColumnFixedString,
	ColumnNullable,
	ColumnString,
	ColumnVector,
	ColumnWide,
	concatColumns,
	type VectorKind,
	type WideKind,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { distinctTable } from "../../processors/hash-table/choose.ts";
import { type ArrayType, type DataType, getLeastSupertype, getLeastSupertypeOrVariant, isArray } from "../../types/index.ts";
import type { Argument, FunctionContext } from "../function.ts";

/** Parts that many functions of arrays share. */

/** The arrays of a column that may be constant, with offsets from zero and no elements outside of them. */
export function arraysOf(column: Column): ColumnArray {
	return (column.full() as ColumnArray).compact();
}

/** One array for all rows, or one for each. */
export interface ArraySource {
	readonly data: Column;
	readonly type: DataType;
	/** Where the array of a row starts and ends in {@link data}. */
	start(row: number): number;
	end(row: number): number;
}

/** Reads arrays without making copies of a constant one. */
export function arraySource({ column, type }: Pick<Argument, "column" | "type">): ArraySource {
	const nested = (type as ArrayType).nested;
	if (column instanceof ColumnConst) {
		const { offsets, data } = column.data as ColumnArray;
		const start = offsets[0]!;
		const end = offsets[1]!;
		return { data, type: nested, start: () => start, end: () => end };
	}
	const { offsets, data } = column as ColumnArray;
	return { data, type: nested, start: (row) => offsets[row]!, end: (row) => offsets[row + 1]! };
}

export function sameOffsets(a: Uint32Array, b: Uint32Array): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

/** An array for each row that has as many elements as `lengths` says. */
export function offsetsOf(lengths: ArrayLike<number>): Uint32Array {
	const offsets = new Uint32Array(lengths.length + 1);
	for (let row = 0; row < lengths.length; row++) offsets[row + 1] = offsets[row]! + lengths[row]!;
	return offsets;
}

export const ordinal = (n: number): string => ["1st", "2nd", "3rd"][n - 1] ?? `${n}th`;

/** Throws the usual error if an argument is not an array. */
/** What Proton says to columns of the type of the elements of `[]`. */
export function cannotCreate(type: DataType): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Cannot create column of type ${type.name}`);
}

export function needArray(definition: { readonly name: string }, type: DataType): ArrayType {
	if (isArray(type)) return type;
	throw new DbError(
		"ILLEGAL_TYPE_OF_ARGUMENT",
		`First argument for function ${definition.name} must be an array but it has type ${type.name}.`,
	);
}

export const isUint8 = (type: DataType): boolean => type.id === "uint8" || type.id === "bool";

/** A column of numbers over new memory. */
export function u32Column(data: Uint32Array): ColumnVector {
	return new ColumnVector("u32", data);
}

export function u8Column(data: Uint8Array): ColumnVector {
	return new ColumnVector("u8", data);
}

/** 64-bit integers from numbers that need no more than 32 bits. */
export function u64Column(values: Uint32Array): ColumnVector {
	const column = new ColumnVector("u64", allocateVector("u64", values.length));
	const { words } = column;
	for (let i = 0; i < values.length; i++) words[2 * i] = values[i]!;
	return column;
}

/** Memory of a column whose rows are all equally wide, as 32-bit words or bytes: two rows are the same if these are. */
export interface FixedRows {
	readonly data: Int32Array | Uint8Array | Uint16Array;
	/** Items of {@link data} in each row. */
	readonly width: number;
}

export function fixedRows(column: Column): FixedRows | undefined {
	if (column instanceof ColumnVector) {
		const { buffer, byteOffset, length, BYTES_PER_ELEMENT } = column.data;
		if (BYTES_PER_ELEMENT === 1) return { data: new Uint8Array(buffer, byteOffset, length), width: 1 };
		if (BYTES_PER_ELEMENT === 2) return { data: new Uint16Array(buffer, byteOffset, length), width: 1 };
		return { data: new Int32Array(buffer, byteOffset, (length * BYTES_PER_ELEMENT) / 4), width: BYTES_PER_ELEMENT / 4 };
	}
	if (column instanceof ColumnWide) {
		const { buffer, byteOffset, length } = column.data;
		return { data: new Int32Array(buffer, byteOffset, length * 2), width: column.words * 2 };
	}
	if (column instanceof ColumnFixedString) return { data: column.chars, width: column.width };
	return undefined;
}

/** Memory for integers, to be written as 32-bit words. */
export function allocateWords(kind: "i64" | "u64" | WideKind, rows: number): { column: Column; words: Int32Array; width: number } {
	const width = kind.endsWith("64") ? 2 : kind.endsWith("128") ? 4 : 8;
	const column =
		width === 2 ? new ColumnVector(kind as VectorKind, allocateVector(kind as VectorKind, rows)) : wideColumn(kind as WideKind, rows);
	return { column, words: fixedRows(column)!.data as Int32Array, width };
}

const wideColumn = (kind: WideKind, rows: number): ColumnWide =>
	new ColumnWide(kind, new BigUint64Array(rows * (kind.endsWith("128") ? 2 : 4)));

/** Strings and fixed strings as places in one array of bytes. */
export interface Texts {
	readonly chars: Uint8Array;
	start(row: number): number;
	end(row: number): number;
}

export function textsOf(column: Column): Texts | undefined {
	if (column instanceof ColumnString) {
		const { chars, offsets } = column;
		return { chars, start: (row) => offsets[row]!, end: (row) => offsets[row + 1]! };
	}
	if (column instanceof ColumnFixedString) {
		const { chars, width } = column;
		return { chars, start: (row) => row * width, end: (row) => (row + 1) * width };
	}
	return undefined;
}

/** Arrays of consecutive elements of `data`: those of a row begin at `starts[row]`. */
export function takeRanges(data: Column, starts: Uint32Array, offsets: Uint32Array): ColumnArray {
	const rows = new Uint32Array(offsets[starts.length]!);
	for (let row = 0; row < starts.length; row++) {
		let from = starts[row]!;
		for (let i = offsets[row]!; i < offsets[row + 1]!; i++) rows[i] = from++;
	}
	return new ColumnArray(offsets, data.gather(rows));
}

/** Rows of several columns taken in turn: the first of each, then the second of each, and so on. The columns have one structure. */
export function interleave(columns: readonly Column[], rows: number): Column {
	const count = columns.length;
	if (count === 1) return columns[0]!.full();
	const plain = columns.map((column) => (column instanceof ColumnConst ? column.data : column));
	if (rows === 1) return concatColumns(plain);
	const taken = new Uint32Array(rows * count);
	let start = 0;
	for (let i = 0; i < count; i++) {
		const step = columns[i]!.isConst ? 0 : 1;
		for (let row = 0, at = i; row < rows; row++, at += count) taken[at] = start + row * step;
		start += plain[i]!.size;
	}
	return concatColumns(plain).gather(taken);
}

/** Gives rows of columns the same number if they hold the same bytes. */
export function numberRows(columns: readonly Column[], types: readonly DataType[], rows: number): { groups: Uint32Array; count: number } {
	const groups = new Uint32Array(rows);
	const table = distinctTable(columns, types);
	table.insert(columns, rows, groups);
	return { groups, count: table.size };
}

/** The type that holds values of all types, as literals of arrays and maps choose it. */
export function commonType(list: readonly DataType[], { settings }: FunctionContext): DataType {
	const allowsVariant = settings.bool("allow_experimental_variant_type") && settings.bool("use_variant_as_common_type");
	return allowsVariant ? getLeastSupertypeOrVariant(list) : getLeastSupertype(list);
}

/** Reads numbers as signed integers of 64 bits, the way C++ converts them. Very large ones lose digits. */
export function integerReader(column: Column): (row: number) => number {
	if (column instanceof ColumnNullable) return integerReader(column.nested);
	if (column instanceof ColumnConst) {
		const value = integerReader(column.data)(0);
		return () => value;
	}
	const { data, kind } = column as ColumnVector;
	if (kind === "u64" || kind === "i64" || column instanceof ColumnWide) {
		const { data: words, width } = fixedRows(column)!;
		return (row) => words[width * row + 1]! * 4294967296 + (words[width * row]! >>> 0);
	}
	if (kind === "f32" || kind === "f64") {
		return (row) => {
			const value = Math.trunc(data[row] as number);
			return Math.abs(value) < 2 ** 63 ? value : -(2 ** 63);
		};
	}
	return (row) => data[row] as number;
}

/** Reads numbers of up to 64 bits as doubles. Large integers are rounded. */
export function numberReader(column: Column): (row: number) => number {
	if (column instanceof ColumnConst) {
		const value = Number(column.value);
		return () => value;
	}
	const { data, kind } = column as ColumnVector;
	if (kind === "i64" || kind === "u64") {
		const { words } = column as ColumnVector;
		return kind === "i64"
			? (row) => words[2 * row + 1]! * 4294967296 + (words[2 * row]! >>> 0)
			: (row) => (words[2 * row + 1]! >>> 0) * 4294967296 + (words[2 * row]! >>> 0);
	}
	return (row) => data[row] as number;
}
