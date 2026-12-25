import type { AggregateFunctionType } from "../../aggregates/aggregate-function.ts";
import {
	type AggregateStateValue,
	type Column,
	type ColumnAggregateState,
	type ColumnArray,
	type ColumnConst,
	ColumnFixedString,
	type ColumnLowCardinality,
	type ColumnMap,
	ColumnNullable,
	type ColumnObject,
	ColumnString,
	type ColumnTuple,
	type ColumnVariant,
	ColumnVector,
	ColumnWide,
	dynamicBytes,
	NULL_DISCRIMINATOR,
	vectorWidth,
} from "../../columns/index.ts";
import { stringToBytes } from "../../common/bstr.ts";
import { ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import type {
	ArrayType,
	DataType,
	JsonType,
	LowCardinalityType,
	MapType,
	NullableType,
	TupleType,
	VariantType,
} from "../../types/index.ts";

/** Bytes that a value takes in columns whose values are all of one size, or 0 for others. */
export function fixedWidth(column: Column): number {
	if (column instanceof ColumnVector) return vectorWidth[column.kind];
	if (column instanceof ColumnWide) return column.words * 8;
	if (column instanceof ColumnFixedString) return column.width;
	return 0;
}

function bytesOf(array: ArrayBufferView): Uint8Array {
	return new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
}

/** The values of a column with a {@link fixedWidth} as they lie in memory. */
export function rawBytes(column: Column): Uint8Array {
	return column instanceof ColumnFixedString ? column.chars : bytesOf((column as ColumnVector | ColumnWide).data);
}

/** The values as 32-bit words, or nothing if they are smaller or do not begin at a word. */
function rawWords(column: Column, width: number): Int32Array | undefined {
	if (width % 4 !== 0) return undefined;
	const bytes = rawBytes(column);
	return bytes.byteOffset % 4 === 0 ? new Int32Array(bytes.buffer, bytes.byteOffset, bytes.length >> 2) : undefined;
}

/** How several keys of fixed sizes lie next to each other in one key. */
export interface PackedLayout {
	/** 32-bit words of the whole. */
	readonly words: number;
	/** Bytes at the start with a bit for each key that is null. */
	readonly nullBytes: number;
	/** The keys in the order in which they are written. */
	readonly order: readonly number[];
}

/** Values of up to 64 bits as pairs of words. Smaller ones are filled up with zeros. */
export function numberWords(column: Column): Int32Array {
	const width = fixedWidth(column);
	const words = rawWords(column, width);
	if (width === 8 && words) return words;
	const rows = column.size;
	const result = new Int32Array(rows * 2);
	if (width === 4 && words) {
		for (let row = 0; row < rows; row++) result[2 * row] = words[row]!;
		return result;
	}
	const bytes = rawBytes(column);
	if (width === 1) for (let row = 0; row < rows; row++) result[2 * row] = bytes[row]!;
	else if (width === 2) for (let row = 0; row < rows; row++) result[2 * row] = bytes[2 * row]! | (bytes[2 * row + 1]! << 8);
	else {
		const target = bytesOf(result);
		for (let row = 0; row < rows; row++) for (let i = 0; i < width; i++) target[8 * row + i] = bytes[row * width + i]!;
	}
	return result;
}

/** Writes keys of fixed sizes next to each other. Nulls take no place, only their bit at the start is set. */
export function packKeys(columns: readonly Column[], rows: number, layout: PackedLayout): Int32Array {
	const { words, nullBytes, order } = layout;
	const result = new Int32Array(rows * words);
	const bytes = bytesOf(result);
	const step = words * 4;
	if (nullBytes > 0) {
		const ends = new Uint8Array(rows).fill(nullBytes);
		for (const index of order) {
			const column = columns[index]!;
			const nulls = column instanceof ColumnNullable ? column.nulls : undefined;
			const nested = column instanceof ColumnNullable ? column.nested : column;
			const width = fixedWidth(nested);
			const source = rawBytes(nested);
			for (let row = 0; row < rows; row++) {
				const base = row * step;
				if (nulls && nulls[row] !== 0) {
					bytes[base + (index >> 3)]! |= 1 << (index & 7);
					continue;
				}
				const to = base + ends[row]!;
				for (let i = 0, from = row * width; i < width; i++) bytes[to + i] = source[from + i]!;
				ends[row]! += width;
			}
		}
		return result;
	}
	let at = 0;
	for (const index of order) {
		const column = columns[index]!;
		const width = fixedWidth(column);
		const source = at % 4 === 0 ? rawWords(column, width) : undefined;
		if (source && width === 4) for (let row = 0, to = at >> 2; row < rows; row++, to += words) result[to] = source[row]!;
		else if (source) {
			const count = width >> 2;
			for (let row = 0, to = at >> 2; row < rows; row++, to += words)
				for (let i = 0; i < count; i++) result[to + i] = source[row * count + i]!;
		} else {
			const raw = rawBytes(column);
			if (width === 1) for (let row = 0, to = at; row < rows; row++, to += step) bytes[to] = raw[row]!;
			else for (let row = 0, to = at; row < rows; row++, to += step) for (let i = 0; i < width; i++) bytes[to + i] = raw[row * width + i]!;
		}
		at += width;
	}
	return result;
}

function stateBytes(column: ColumnAggregateState, row: number, type: DataType | undefined): Uint8Array {
	if (type?.id !== "aggregate_function") throw new DbError("ILLEGAL_COLUMN", "States of aggregate functions cannot be keys here");
	const writer = new ByteWriter();
	(type as AggregateFunctionType).function.serialize((column.get(row) as AggregateStateValue).state, writer);
	return writer.view();
}

/** The values of paths with a type, and then the number of other paths, each with its name and its value with the type of that. */
function objectBytes(column: ColumnObject, row: number, type: DataType | undefined): Uint8Array {
	const writer = new ByteWriter();
	const paths = (type as JsonType | undefined)?.typedPaths;
	for (const [path, values] of column.typedPaths) {
		const bytes = new Uint8Array(valueSize(values, row, paths?.get(path)));
		writeValue(values, row, bytes, 0, paths?.get(path));
		writer.append(bytes);
	}
	const others = column.untypedAt(row);
	writer.u64(BigInt(others.length));
	for (const [path, values, at] of others) {
		const value = dynamicBytes(values, at);
		writer.u64(BigInt(path.length));
		writer.append(stringToBytes(path));
		writer.u64(BigInt(value.length));
		writer.append(value);
	}
	return writer.view();
}

/** Bytes that {@link writeValue} needs. */
function valueSize(column: Column, row: number, type: DataType | undefined): number {
	const width = fixedWidth(column);
	if (width > 0) return width;
	switch (column.kind) {
		case "string":
			return 9 + (column as ColumnString).lengthAt(row);
		case "fixed_string":
		case "nothing":
			return 0;
		case "nullable": {
			const { nested, nulls } = column as ColumnNullable;
			return nulls[row] !== 0 ? 1 : 1 + valueSize(nested, row, (type as NullableType | undefined)?.nested);
		}
		case "array": {
			const { offsets, data } = column as ColumnArray;
			const nested = (type as ArrayType | undefined)?.nested;
			let size = 8;
			const itemWidth = fixedWidth(data);
			if (itemWidth > 0) return size + itemWidth * (offsets[row + 1]! - offsets[row]!);
			for (let i = offsets[row]!; i < offsets[row + 1]!; i++) size += valueSize(data, i, nested);
			return size;
		}
		case "map":
			return valueSize((column as ColumnMap).nested, row, (type as MapType | undefined)?.nested);
		case "tuple": {
			const { elements } = column as ColumnTuple;
			if (elements.length === 0) return 1;
			let size = 0;
			for (let i = 0; i < elements.length; i++) size += valueSize(elements[i]!, row, (type as TupleType | undefined)?.elements[i]);
			return size;
		}
		case "low_cardinality": {
			const { dictionary, indexes } = column as ColumnLowCardinality;
			return valueSize(dictionary, indexes[row]!, (type as LowCardinalityType | undefined)?.nested);
		}
		case "const":
			return valueSize((column as ColumnConst).data, 0, type);
		case "variant": {
			const { variants, discriminators, offsets, types } = column as ColumnVariant;
			const index = discriminators[row]!;
			if (index === NULL_DISCRIMINATOR) return 1;
			const inner = (type as VariantType | undefined)?.variants?.find((variant) => variant.name === types[index]);
			return 1 + valueSize(variants[index]!, offsets[row]!, inner);
		}
		case "dynamic":
			return column.isNullAt(row) ? 1 : 9 + dynamicBytes(column as ColumnVariant, row).length;
		case "object":
			return objectBytes(column as ColumnObject, row, type).length;
		case "aggregate_state":
			return 8 + stateBytes(column as ColumnAggregateState, row, type).length;
		default:
			throw new DbError("NOT_IMPLEMENTED", `Method serializeValueIntoArena is not supported for ${column.kind}`);
	}
}

/** The length of a string, array and the like before its items: 64 bits. */
function writeLength(bytes: Uint8Array, at: number, length: number): number {
	bytes[at] = length;
	bytes[at + 1] = length >>> 8;
	bytes[at + 2] = length >>> 16;
	bytes[at + 3] = length >>> 24;
	return at + 8;
}

/** A string has a zero byte at its end, which counts. */
function writeText(column: ColumnString, row: number, bytes: Uint8Array, at: number): number {
	const start = column.offsets[row]!;
	const end = column.offsets[row + 1]!;
	return copyBytes(column.chars, start, end, bytes, writeLength(bytes, at, end - start + 1)) + 1;
}

function copyBytes(from: Uint8Array, start: number, end: number, to: Uint8Array, at: number): number {
	if (end - start > 64) {
		to.set(from.subarray(start, end), at);
		return at + end - start;
	}
	while (start < end) to[at++] = from[start++]!;
	return at;
}

/** Writes a value so that different values give different bytes, whatever follows. The target has zeros. Returns the end. */
function writeValue(column: Column, row: number, bytes: Uint8Array, at: number, type: DataType | undefined): number {
	const width = fixedWidth(column);
	if (width > 0) return copyBytes(rawBytes(column), row * width, (row + 1) * width, bytes, at);
	switch (column.kind) {
		case "string":
			return writeText(column as ColumnString, row, bytes, at);
		case "nullable": {
			const { nested, nulls } = column as ColumnNullable;
			bytes[at++] = nulls[row]!;
			return nulls[row] !== 0 ? at : writeValue(nested, row, bytes, at, (type as NullableType | undefined)?.nested);
		}
		case "array": {
			const { offsets, data } = column as ColumnArray;
			const nested = (type as ArrayType | undefined)?.nested;
			const start = offsets[row]!;
			const end = offsets[row + 1]!;
			at = writeLength(bytes, at, end - start);
			const itemWidth = fixedWidth(data);
			if (itemWidth > 0) return copyBytes(rawBytes(data), start * itemWidth, end * itemWidth, bytes, at);
			for (let i = start; i < end; i++) at = writeValue(data, i, bytes, at, nested);
			return at;
		}
		case "map":
			return writeValue((column as ColumnMap).nested, row, bytes, at, (type as MapType | undefined)?.nested);
		case "tuple": {
			const { elements } = column as ColumnTuple;
			if (elements.length === 0) return at + 1;
			for (let i = 0; i < elements.length; i++) {
				at = writeValue(elements[i]!, row, bytes, at, (type as TupleType | undefined)?.elements[i]);
			}
			return at;
		}
		case "low_cardinality": {
			const { dictionary, indexes } = column as ColumnLowCardinality;
			return writeValue(dictionary, indexes[row]!, bytes, at, (type as LowCardinalityType | undefined)?.nested);
		}
		case "const":
			return writeValue((column as ColumnConst).data, 0, bytes, at, type);
		case "variant": {
			const { variants, discriminators, offsets, types } = column as ColumnVariant;
			const index = discriminators[row]!;
			bytes[at++] = index;
			if (index === NULL_DISCRIMINATOR) return at;
			const inner = (type as VariantType | undefined)?.variants?.find((variant) => variant.name === types[index]);
			return writeValue(variants[index]!, offsets[row]!, bytes, at, inner);
		}
		case "dynamic": {
			if (column.isNullAt(row)) {
				bytes[at] = 1;
				return at + 1;
			}
			const value = dynamicBytes(column as ColumnVariant, row);
			return copyBytes(value, 0, value.length, bytes, writeLength(bytes, at + 1, value.length));
		}
		case "object": {
			const values = objectBytes(column as ColumnObject, row, type);
			return copyBytes(values, 0, values.length, bytes, at);
		}
		case "aggregate_state": {
			const state = stateBytes(column as ColumnAggregateState, row, type);
			return copyBytes(state, 0, state.length, bytes, writeLength(bytes, at, state.length));
		}
		default:
			return at;
	}
}

/** Adds the size of each row to `sizes`. */
function addSizes(column: Column, rows: number, sizes: Uint32Array, type: DataType | undefined): void {
	const width = fixedWidth(column);
	if (width > 0) for (let row = 0; row < rows; row++) sizes[row]! += width;
	else if (column instanceof ColumnString) {
		const { offsets } = column;
		for (let row = 0; row < rows; row++) sizes[row]! += 9 + offsets[row + 1]! - offsets[row]!;
	} else for (let row = 0; row < rows; row++) sizes[row]! += valueSize(column, row, type);
}

/** Writes the value of each row to where `ends` says, and moves those places. */
function writeColumn(column: Column, rows: number, bytes: Uint8Array, ends: Uint32Array, type: DataType | undefined): void {
	const width = fixedWidth(column);
	if (width > 0) {
		const raw = rawBytes(column);
		for (let row = 0, from = 0; row < rows; row++) {
			const to = ends[row]!;
			for (let i = 0; i < width; i++) bytes[to + i] = raw[from++]!;
			ends[row] = to + width;
		}
	} else if (column instanceof ColumnString) for (let row = 0; row < rows; row++) ends[row] = writeText(column, row, bytes, ends[row]!);
	else for (let row = 0; row < rows; row++) ends[row] = writeValue(column, row, bytes, ends[row]!, type);
}

/** Writes the keys of each row one after the other, so that rows with different keys give different strings. */
export function serializeKeys(columns: readonly Column[], rows: number, types?: readonly DataType[]): ColumnString {
	const offsets = new Uint32Array(rows + 1);
	const sizes = offsets.subarray(1);
	for (const [i, column] of columns.entries()) addSizes(column, rows, sizes, types?.[i]);
	for (let row = 0; row < rows; row++) offsets[row + 1]! += offsets[row]!;
	const bytes = new Uint8Array(offsets[rows]!);
	const ends = offsets.slice(0, rows);
	for (const [i, column] of columns.entries()) writeColumn(column, rows, bytes, ends, types?.[i]);
	return new ColumnString(offsets, bytes);
}
