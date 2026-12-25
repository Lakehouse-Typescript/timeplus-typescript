import { ColumnString, ColumnVector } from "../../columns/index.ts";
import { viewOf } from "../../common/hash/index.ts";
import { type Kernels, kernels } from "../../common/kernels/index.ts";
import { type Compare, keyCompare, type SortKey } from "./compare.ts";

/** Limits up to this one are worth a search. */
export const MOST_FIRST_ROWS = 1000;
/** Each of the first rows has to stand for so many. */
const LEAST_SHARE = 8;
/** Fewer texts are not worth the way into a kernel. */
const LEAST_FOR_KERNEL = 256;

/** Compares rows of one column without any preparation for the comparison of many. */
function compareFew(key: SortKey): Compare {
	const { column, direction, nullsDirection, collator } = key;
	if (column.kind === "late") return (a, b) => direction * column.compare(a, column, b, nullsDirection);
	return column instanceof ColumnString && !collator ? (a, b) => direction * column.compare(a, column, b) : keyCompare(key);
}

/** The next row in `[from, to)` that does not come after the row `bound` by one column. `to` if there is none. */
type Search = (from: number, to: number, bound: number) => number;

function searchNumbers(data: ArrayLike<number>, isUp: boolean): Search {
	return isUp
		? (from, to, bound) => {
				const value = data[bound]!;
				let row = from;
				while (row < to && !(data[row]! <= value)) row++;
				return row;
			}
		: (from, to, bound) => {
				const value = data[bound]!;
				let row = from;
				while (row < to && !(data[row]! >= value)) row++;
				return row;
			};
}

/** 64-bit integers, by their halves. */
function searchWords(words: Int32Array, isSigned: boolean, isUp: boolean): Search {
	const flip = isSigned ? 0 : 0x80000000 | 0;
	return (from, to, bound) => {
		const high = words[2 * bound + 1]! ^ flip;
		const low = words[2 * bound]! >>> 0;
		let row = from;
		for (; row < to; row++) {
			const other = words[2 * row + 1]! ^ flip;
			if (other === high) {
				const rest = words[2 * row]! >>> 0;
				if (isUp ? rest <= low : rest >= low) break;
			} else if (other < high === isUp) break;
		}
		return row;
	};
}

/** Texts, four bytes at a time. Bytes in the order of a text make a number that compares like the text once its highest bit is flipped. */
function searchTexts({ offsets, chars }: ColumnString, isUp: boolean): Search {
	const view = viewOf(chars);
	const flip = 0x80000000 | 0;
	return (from, to, bound) => {
		const text = offsets[bound]!;
		const size = offsets[bound + 1]! - text;
		const words = Int32Array.from({ length: size >> 2 }, (_, i) => view.getInt32(text + 4 * i) ^ flip);
		for (let row = from; row < to; row++) {
			const start = offsets[row]!;
			const length = offsets[row + 1]! - start;
			const shared = (length < size ? length : size) >> 2;
			let i = 0;
			let word = 0;
			while (i < shared && (word = view.getInt32(start + 4 * i) ^ flip) === words[i]) i++;
			if (i < shared) {
				if (word < words[i]! === isUp) return row;
				continue;
			}
			const shorter = length < size ? length : size;
			let at = 4 * i;
			while (at < shorter && chars[start + at] === chars[text + at]) at++;
			if (at < shorter ? chars[start + at]! < chars[text + at]! === isUp : isUp ? length <= size : length >= size) return row;
		}
		return to;
	};
}

/** Texts that the kernel looks at together. If they have more bytes than this, it takes longer to copy them than to compare them here. */
const PIECE = { rows: 4096, bytes: 1 << 19 } as const;
/** Where they are in the memory: behind the text that they are compared with, first their offsets and then the texts. */
const PLACES = { offsets: 4096, chars: 4096 + 4 * (PIECE.rows + 1) } as const;

function searchTextsInKernel({ run, bytes }: Kernels, { offsets, chars }: ColumnString, isUp: boolean, otherwise: Search): Search {
	/** The rows of the piece, and whether they are in the memory. */
	let first = 0;
	let end = 0;
	let fits = false;
	return (from, to, bound) => {
		const text = chars.subarray(offsets[bound], offsets[bound + 1]);
		if (text.length > PLACES.offsets - 16) return otherwise(from, to, bound);
		const memory = bytes(PLACES.chars + PIECE.bytes + 16);
		memory.set(text);
		for (let row = from; row < to; row = end) {
			if (row >= end) {
				first = row;
				end = Math.min(to, row + PIECE.rows);
				const start = offsets[first]!;
				fits = offsets[end]! - start <= PIECE.bytes;
				if (fits) {
					new Uint32Array(memory.buffer, PLACES.offsets).set(offsets.subarray(first, end + 1));
					memory.set(chars.subarray(start, offsets[end]), PLACES.chars);
				}
			}
			const at = PLACES.offsets + 4 * (row - first);
			const found = fits
				? row + run.texts_search(at, end - row, PLACES.chars - offsets[first]!, 0, text.length, isUp ? 1 : -1)
				: otherwise(row, end, bound);
			if (found < end) return found;
		}
		return to;
	};
}

function searchFor({ column, direction, nullsDirection, collator }: SortKey, compare: Compare): Search {
	const isUp = direction > 0;
	if (column instanceof ColumnString && !collator) {
		const search = searchTexts(column, isUp);
		const quick = column.size < LEAST_FOR_KERNEL ? undefined : kernels();
		return quick ? searchTextsInKernel(quick, column, isUp, search) : search;
	}
	if (column instanceof ColumnVector) {
		if (column.kind === "i64" || column.kind === "u64") return searchWords(column.words, column.kind === "i64", isUp);
		const data = column.data as ArrayLike<number>;
		if (column.kind !== "f32" && column.kind !== "f64") return searchNumbers(data, isUp);
		// nan is neither less nor greater than anything, so it must come last, and not be among the first rows
		const search = searchNumbers(data, isUp);
		if (nullsDirection * direction > 0) return (from, to, bound) => (Number.isNaN(data[bound]!) ? from : search(from, to, bound));
	}
	return (from, to, bound) => {
		let row = from;
		while (row < to && compare(row, bound) > 0) row++;
		return row;
	};
}

/**
 * The first rows in sorted order, if few of many are asked for and no two of them are equal. Else nothing: the order of equal rows depends
 * on the way of sorting.
 */
export function firstRows(keys: readonly SortKey[], rows: number, limit: number): Uint32Array | undefined {
	if (limit > MOST_FIRST_ROWS || rows < LEAST_SHARE * limit) return undefined;
	const full = keys.map((key, i): SortKey => (i > 0 && key.column.kind === "late" ? key : { ...key, column: key.column.full() }));
	const compares = full.map(compareFew);
	const compare: Compare = (a, b) => {
		for (const one of compares) {
			const result = one(a, b);
			if (result !== 0) return result;
		}
		return 0;
	};
	// One row more than needed, to see if the last one is equal to one that is left out.
	const best = new Uint32Array(limit + 1);
	let count = 0;
	const place = (row: number): void => {
		let low = 0;
		let high = count;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (compare(best[middle]!, row) <= 0) low = middle + 1;
			else high = middle;
		}
		if (low > limit) return;
		best.copyWithin(low + 1, low, Math.min(count, limit));
		best[low] = row;
		if (count <= limit) count++;
	};
	let row = 0;
	while (row <= limit) place(row++);
	const search = searchFor(full[0]!, compares[0]!);
	while ((row = search(row, rows, best[limit]!)) < rows) place(row++);
	for (let i = 0; i < limit; i++) if (compare(best[i]!, best[i + 1]!) === 0) return undefined;
	return best.subarray(0, limit);
}
