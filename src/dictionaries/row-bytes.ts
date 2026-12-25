import {
	allocateVector,
	type Column,
	ColumnArray,
	ColumnFixedString,
	ColumnLowCardinality,
	ColumnNullable,
	ColumnString,
	ColumnVector,
	ColumnWide,
	concatColumns,
	vectorWidth,
} from "../columns/index.ts";

/** Reads what `serializeKeys` has written. */

/** Reads the lengths in front of strings and arrays, and moves the places behind them. Returns where the items of each row begin. */
function readLengths(bytes: Uint8Array, places: Uint32Array): Uint32Array {
	const offsets = new Uint32Array(places.length + 1);
	for (let row = 0; row < places.length; row++) {
		const at = places[row]!;
		const length = bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24);
		offsets[row + 1] = offsets[row]! + (length >>> 0);
		places[row] = at + 8;
	}
	return offsets;
}

function readFixed(bytes: Uint8Array, places: Uint32Array, width: number, target: Uint8Array): void {
	let to = 0;
	for (let row = 0; row < places.length; row++) {
		const from = places[row]!;
		for (let i = 0; i < width; i++) target[to++] = bytes[from + i]!;
		places[row] = from + width;
	}
}

function readStrings(bytes: Uint8Array, places: Uint32Array): ColumnString {
	const offsets = readLengths(bytes, places);
	// The zero at the end of each string is not part of it.
	for (let row = 0; row < places.length; row++) offsets[row + 1]! -= row + 1;
	const chars = new Uint8Array(offsets[places.length]!);
	for (let row = 0; row < places.length; row++) {
		const from = places[row]!;
		const length = offsets[row + 1]! - offsets[row]!;
		chars.set(bytes.subarray(from, from + length), offsets[row]);
		places[row] = from + length + 1;
	}
	return new ColumnString(offsets, chars);
}

function readNullable({ nested }: ColumnNullable, bytes: Uint8Array, places: Uint32Array): ColumnNullable {
	const nulls = new Uint8Array(places.length);
	const present: number[] = [];
	for (let row = 0; row < places.length; row++) {
		nulls[row] = bytes[places[row]!++]!;
		if (nulls[row] === 0) present.push(row);
	}
	const own = Uint32Array.from(present, (row) => places[row]!);
	const values = readValues(nested, bytes, own);
	const order = new Int32Array(places.length).fill(-1);
	for (const [i, row] of present.entries()) {
		order[row] = i;
		places[row] = own[i]!;
	}
	return new ColumnNullable(values.gather(order), nulls);
}

function readArrays({ data }: ColumnArray, bytes: Uint8Array, places: Uint32Array): ColumnArray {
	const offsets = readLengths(bytes, places);
	const rows = places.length;
	const count = offsets[rows]!;
	if (data instanceof ColumnVector || data instanceof ColumnWide) {
		const items = new Uint32Array(count);
		for (let row = 0; row < rows; row++) {
			for (let i = offsets[row]!; i < offsets[row + 1]!; i++) {
				items[i] = places[row]!;
				places[row]! += vectorWidth[data.kind];
			}
		}
		return new ColumnArray(offsets, readValues(data, bytes, items));
	}
	// One can only tell where an item begins after the one before it was read: first those that come first in their rows, then the second ones.
	const parts: Column[] = [data.slice(0, 0)];
	const order = new Int32Array(count);
	let done = 0;
	for (let rank = 0; done < count; rank++) {
		const withItem = Int32Array.from(places.keys()).filter((row) => offsets[row]! + rank < offsets[row + 1]!);
		const own = Uint32Array.from(withItem, (row) => places[row]!);
		parts.push(readValues(data, bytes, own));
		for (let i = 0; i < own.length; i++) {
			const row = withItem[i]!;
			places[row] = own[i]!;
			order[offsets[row]! + rank] = done++;
		}
	}
	return new ColumnArray(offsets, concatColumns(parts).gather(order));
}

/** Reads a value from each of some places, and moves them behind it. The columns of the values are like `sample`. */
export function readValues(sample: Column, bytes: Uint8Array, places: Uint32Array): Column {
	if (sample instanceof ColumnVector) {
		const data = allocateVector(sample.kind, places.length);
		readFixed(bytes, places, vectorWidth[sample.kind], new Uint8Array(data.buffer));
		return new ColumnVector(sample.kind, data);
	}
	if (sample instanceof ColumnWide) {
		const data = new BigUint64Array(places.length * sample.words);
		readFixed(bytes, places, 8 * sample.words, new Uint8Array(data.buffer));
		return new ColumnWide(sample.kind, data);
	}
	if (sample instanceof ColumnString) return readStrings(bytes, places);
	if (sample instanceof ColumnFixedString) {
		const chars = new Uint8Array(places.length * sample.width);
		readFixed(bytes, places, sample.width, chars);
		return new ColumnFixedString(sample.width, chars);
	}
	if (sample instanceof ColumnLowCardinality) return ColumnLowCardinality.encode(readValues(sample.dictionary, bytes, places));
	if (sample instanceof ColumnNullable) return readNullable(sample, bytes, places);
	return readArrays(sample as ColumnArray, bytes, places);
}
