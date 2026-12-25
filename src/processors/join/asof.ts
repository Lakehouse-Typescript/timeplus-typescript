import { type Column, ColumnVector } from "../../columns/index.ts";
import type { DataType } from "../../types/index.ts";
import type { AsofInequality } from "../descriptions.ts";
import { type RadixKeys, radixKeys, radixSort } from "../sort/radix.ts";
import { trySort, unstableSort } from "../sort/unstable.ts";

/** Longer lists of integers are sorted digit by digit. */
const LONG_LIST = 256;

/** Compares places of two columns. */
type Compare = (left: number, right: number) => number;

/** The words to compare a column by. Both zeros are the same. */
function comparableWords(column: Column): RadixKeys | undefined {
	if (column instanceof ColumnVector && (column.kind === "f32" || column.kind === "f64")) {
		return radixKeys(
			new ColumnVector(
				column.kind,
				(column.data as Float64Array).map((value) => value + 0),
			),
			1,
			true,
		);
	}
	return radixKeys(column, 1, true);
}

function comparison(left: Column, right: Column, a: RadixKeys | undefined, b: RadixKeys | undefined): Compare {
	if (!a || !b) return (i, j) => left.compare(i, right, j, 1);
	const { low: aLow, high: aHigh } = a;
	const { low: bLow, high: bHigh } = b;
	if (!aHigh || !bHigh) return (i, j) => aLow[i]! - bLow[j]!;
	return (i, j) => aHigh[i]! - bHigh[j]! || aLow[i]! - bLow[j]!;
}

/** Finds the nearest row among those with the same key. Lists are sorted when they are first needed. */
export class AsofIndex {
	readonly #starts: Uint32Array;
	readonly #rows: Uint32Array;
	readonly #sorted: Uint8Array;
	readonly #column: Column;
	readonly #descending: boolean;
	readonly #strict: boolean;
	readonly #compare: Compare;
	readonly #words: RadixKeys | undefined;
	readonly #isInteger: boolean;

	/** `groups` has the group of each row, or `none`. */
	constructor(groups: Uint32Array, size: number, column: Column, type: DataType, inequality: AsofInequality, none: number) {
		const starts = new Uint32Array(size + 1);
		for (const group of groups) if (group !== none) starts[group + 1]!++;
		for (let group = 0; group < size; group++) starts[group + 1]! += starts[group]!;
		const next = starts.slice();
		const rows = new Uint32Array(starts[size]!);
		for (let row = 0; row < groups.length; row++) if (groups[row] !== none) rows[next[groups[row]!]!++] = row;
		this.#starts = starts;
		this.#rows = rows;
		this.#sorted = new Uint8Array(size);
		this.#column = column;
		this.#descending = inequality.startsWith("greater");
		this.#strict = !inequality.endsWith("equals");
		this.#words = comparableWords(column);
		this.#compare = comparison(column, column, this.#words, this.#words);
		this.#isInteger = column instanceof ColumnVector && !/^(float|decimal|datetime64|time64)/.test(type.id);
	}

	#sort(group: number): void {
		this.#sorted[group] = 1;
		const begin = this.#starts[group]!;
		const end = this.#starts[group + 1]!;
		if (end - begin < 2) return;
		const compare = this.#compare;
		const rows = this.#rows;
		const less = this.#descending ? (a: number, b: number) => compare(a, b) > 0 : (a: number, b: number) => compare(a, b) < 0;
		if (!this.#isInteger || end - begin <= LONG_LIST) {
			unstableSort(rows, begin, end, less);
		} else if (!trySort(rows, begin, end, less)) {
			radixSort(rows, begin, end, this.#words!);
			if (this.#descending) rows.subarray(begin, end).reverse();
		}
	}

	/** Looks for the nearest rows to the values of the left side. The answer has `missing` where there is none. */
	find(groups: Uint32Array, values: Column, none: number, missing: number): Uint32Array {
		const found = new Uint32Array(groups.length).fill(missing);
		const compare = comparison(values, this.#column, comparableWords(values), this.#words);
		const rows = this.#rows;
		const [descending, strict] = [this.#descending, this.#strict];
		for (let row = 0; row < groups.length; row++) {
			const group = groups[row]!;
			if (group === none) continue;
			if (this.#sorted[group] === 0) this.#sort(group);
			let low = this.#starts[group]!;
			const end = this.#starts[group + 1]!;
			let high = end;
			while (low < high) {
				const middle = (low + high) >>> 1;
				const order = descending ? -compare(row, rows[middle]!) : compare(row, rows[middle]!);
				if (order > 0 || (strict && order === 0)) low = middle + 1;
				else high = middle;
			}
			if (low < end) found[row] = rows[low]!;
		}
		return found;
	}
}
