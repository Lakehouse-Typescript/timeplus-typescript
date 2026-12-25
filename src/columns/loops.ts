import type { RowIndexes } from "./column.ts";

/**
 * Values of 1, 2 or 4 bytes as one number each, or of 8 bytes as two. What the bytes stand for does not matter for copying. So there is one
 * loop for each width; a loop for arrays of all kinds would be five times slower, since engines have to look up the kind for each value.
 */
export type Cells = Uint8Array | Uint16Array | Int32Array;

/** 1 if a byte is not 0. It takes no branch, whose outcome a processor could guess wrong. */
export const isSet = (byte: number): number => (byte + 255) >> 8;

/** How many of the bytes `[start, end)` are not 0. */
export function countSet(mask: Uint8Array, start = 0, end: number = mask.length): number {
	let count = 0;
	let i = start;
	for (; i < end && (mask.byteOffset + i) % 4 !== 0; i++) count += isSet(mask[i]!);
	if (end - i >= 32) {
		const words = new Int32Array(mask.buffer, mask.byteOffset + i, (end - i) >> 2);
		for (let k = 0; k < words.length; k++) {
			const word = words[k]!;
			// The highest bit of each byte is set if any bit of the byte is.
			const set = (((word & 0x7f7f7f7f) + 0x7f7f7f7f) | word) & 0x80808080;
			count += Math.imul(set >>> 7, 0x01010101) >>> 24;
		}
		i += 4 * words.length;
	}
	for (; i < end; i++) count += isSet(mask[i]!);
	return count;
}

function gatherBytes(source: Uint8Array, rows: RowIndexes, target: Uint8Array): void {
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i]!;
		if (row >= 0) target[i] = source[row]!;
	}
}

function gatherHalves(source: Uint16Array, rows: RowIndexes, target: Uint16Array): void {
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i]!;
		if (row >= 0) target[i] = source[row]!;
	}
}

function gatherWords(source: Int32Array, rows: RowIndexes, target: Int32Array): void {
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i]!;
		if (row >= 0) target[i] = source[row]!;
	}
}

function gatherPairs(source: Int32Array, rows: RowIndexes, target: Int32Array): void {
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i]!;
		if (row < 0) continue;
		target[2 * i] = source[2 * row]!;
		target[2 * i + 1] = source[2 * row + 1]!;
	}
}

/** Fills `target` with values by their rows. Rows below 0 stand for 0. */
export function gatherCells(width: number, source: Cells, rows: RowIndexes, target: Cells): void {
	if (width === 1) gatherBytes(source as Uint8Array, rows, target as Uint8Array);
	else if (width === 2) gatherHalves(source as Uint16Array, rows, target as Uint16Array);
	else if (width === 4) gatherWords(source as Int32Array, rows, target as Int32Array);
	else gatherPairs(source as Int32Array, rows, target as Int32Array);
}

function filterBytes(source: Uint8Array, mask: Uint8Array, target: Uint8Array): void {
	for (let i = 0, count = 0; i < mask.length && count < target.length; i++) {
		target[count] = source[i]!;
		count += isSet(mask[i]!);
	}
}

function filterHalves(source: Uint16Array, mask: Uint8Array, target: Uint16Array): void {
	for (let i = 0, count = 0; i < mask.length && count < target.length; i++) {
		target[count] = source[i]!;
		count += isSet(mask[i]!);
	}
}

function filterWords(source: Int32Array, mask: Uint8Array, target: Int32Array): void {
	for (let i = 0, count = 0; i < mask.length && count < target.length; i++) {
		target[count] = source[i]!;
		count += isSet(mask[i]!);
	}
}

function filterPairs(source: Int32Array, mask: Uint8Array, target: Int32Array): void {
	for (let i = 0, count = 0; i < mask.length && count < target.length; i++) {
		target[count] = source[2 * i]!;
		target[count + 1] = source[2 * i + 1]!;
		count += 2 * isSet(mask[i]!);
	}
}

/** Fills `target` with the values that have something else than 0 in the mask, which has to have as many of them. */
export function filterCells(width: number, source: Cells, mask: Uint8Array, target: Cells): void {
	if (width === 1) filterBytes(source as Uint8Array, mask, target as Uint8Array);
	else if (width === 2) filterHalves(source as Uint16Array, mask, target as Uint16Array);
	else if (width === 4) filterWords(source as Int32Array, mask, target as Int32Array);
	else filterPairs(source as Int32Array, mask, target as Int32Array);
}

/** Copies one value. */
export function copyCell(width: number, source: Cells, from: number, target: Cells, to: number): void {
	if (width === 1) (target as Uint8Array)[to] = (source as Uint8Array)[from]!;
	else if (width === 2) (target as Uint16Array)[to] = (source as Uint16Array)[from]!;
	else if (width === 4) (target as Int32Array)[to] = (source as Int32Array)[from]!;
	else {
		(target as Int32Array)[2 * to] = (source as Int32Array)[2 * from]!;
		(target as Int32Array)[2 * to + 1] = (source as Int32Array)[2 * from + 1]!;
	}
}

/** The numbers of the rows that have something else than 0 in the mask, of which there are `count`. */
export function maskRows(mask: Uint8Array, count: number): Uint32Array {
	const rows = new Uint32Array(count);
	for (let i = 0, found = 0; i < mask.length && found < count; i++) {
		rows[found] = i;
		found += isSet(mask[i]!);
	}
	return rows;
}
