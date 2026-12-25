import { ColumnString, ColumnVector } from "../../columns/index.ts";
import { viewOf } from "../../common/hash/index.ts";
import { type Compare, keyCompare, type SortKey } from "./compare.ts";

/** Limits up to this one are worth a search. */
const MOST = 1000;
/** Each of the first rows has to stand for so many. */
const LEAST_SHARE = 8;

/** Compares rows of one column without any preparation for the comparison of many. */
function compareFew(key: SortKey): Compare {
	const { column, direction, collator } = key;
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

function searchFor({ column, direction, nullsDirection, collator }: SortKey, compare: Compare): Search {
	const isUp = direction > 0;
	if (column instanceof ColumnString && !collator) return searchTexts(column, isUp);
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
	if (limit > MOST || rows < LEAST_SHARE * limit) return undefined;
	const full = keys.map((key): SortKey => ({ ...key, column: key.column.full() }));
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
