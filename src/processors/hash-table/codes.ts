import { type Column, ColumnLowCardinality, ColumnNullable, ColumnVector } from "../../columns/index.ts";

/** With fewer rows it is not worth it. */
const LEAST_ROWS = 1024;
/** There are at least so many rows for each possible key. */
const ROWS_PER_KEY = 4;
/** Rows that are looked at first, to see soon that values are too far from each other. */
const FIRST_ROWS = 32;

/** The rows of a block by their keys. */
export interface KeyCodes {
	/** For each row the place of its key in `firsts`. */
	readonly places: Uint32Array;
	/** The first row of each key, in ascending order. */
	readonly firsts: Uint32Array;
}

/** The numbers of a column from the least one on, if there are fewer than `limit` of them. */
interface Range {
	readonly data: Int32Array;
	/** Distance of two rows in `data`. */
	readonly step: 1 | 2;
	readonly least: number;
	readonly size: number;
	readonly nulls?: Uint8Array;
}

function rangeOf(data: Int32Array, step: 1 | 2, limit: number): Range | undefined {
	let least = data[0]!;
	let greatest = least;
	for (let i = step; i < data.length; i += step) {
		const value = data[i]!;
		if (value < least) least = value;
		else if (value > greatest) greatest = value;
	}
	return greatest - least < limit ? { data, step, least, size: greatest - least + 1 } : undefined;
}

type FewBytes = Uint8Array | Int8Array | Uint16Array | Int16Array | Uint32Array | Int32Array;

/** All numbers as one kind of array, for which there is quicker code than for many kinds. */
function toInts(data: FewBytes): Int32Array {
	return data.BYTES_PER_ELEMENT === 4 ? new Int32Array(data.buffer, data.byteOffset, data.length) : new Int32Array(data);
}

function rangeOfColumn(column: Column, limit: number): Range | undefined {
	if (column instanceof ColumnNullable) {
		const inner = rangeOfColumn(column.nested, limit);
		return inner && { ...inner, size: inner.size + 1, nulls: column.nulls };
	}
	if (column instanceof ColumnLowCardinality) {
		const size = column.dictionary.size;
		return size <= limit ? { data: toInts(column.indexes), step: 1, least: 0, size } : undefined;
	}
	if (!(column instanceof ColumnVector) || column.kind === "f32" || column.kind === "f64") return undefined;
	if (column.kind !== "u64" && column.kind !== "i64") {
		const data = column.data as FewBytes;
		return rangeOf(toInts(data.subarray(0, FIRST_ROWS)), 1, limit) && rangeOf(toInts(data), 1, limit);
	}
	const { words } = column;
	if (!rangeOf(words.subarray(0, 2 * FIRST_ROWS), 2, limit)) return undefined;
	const high = words[1]!;
	for (let i = 3; i < words.length; i += 2) if (words[i] !== high) return undefined;
	return rangeOf(words, 2, limit);
}

/**
 * Finds the rows with the same key if all columns have only a few numbers close to each other, or values out of a small dictionary. Then
 * a key has to be looked up only once for a block.
 */
export function keyCodes(columns: readonly Column[], rows: number): KeyCodes | undefined {
	if (rows < LEAST_ROWS) return undefined;
	let size = 1;
	const ranges: Range[] = [];
	for (const column of columns) {
		const range = rangeOfColumn(column, Math.floor(rows / ROWS_PER_KEY / size));
		if (!range) return undefined;
		ranges.push(range);
		size *= range.size;
	}
	if (size * ROWS_PER_KEY > rows) return undefined;
	const places = new Uint32Array(rows);
	for (const { data, step, least, size, nulls } of ranges) {
		if (nulls)
			for (let row = 0; row < rows; row++) places[row] = places[row]! * size + (nulls[row] !== 0 ? size - 1 : data[row * step]! - least);
		else for (let row = 0; row < rows; row++) places[row] = places[row]! * size + data[row * step]! - least;
	}
	const known = new Uint32Array(size);
	const firsts = new Uint32Array(size);
	let count = 0;
	for (let row = 0; row < rows; row++) {
		const code = places[row]!;
		if (known[code] === 0) {
			firsts[count++] = row;
			known[code] = count;
		}
		places[row] = known[code]! - 1;
	}
	return { places, firsts: firsts.subarray(0, count) };
}
