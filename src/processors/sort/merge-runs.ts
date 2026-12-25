import { type Column, type ColumnLowCardinality, ColumnNullable, concatColumns } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import type { DataType } from "../../types/index.ts";
import type { SortDescription } from "../descriptions.ts";
import { type Compare, dictionaryRanks, rowsCompare, type SortKey, usedDictionary } from "./compare.ts";
import { MergeQueue } from "./merge-queue.ts";
import { type RadixKeys, radixKeys, radixSortInSteps } from "./radix.ts";

/** Types whose values are the same if they are equal, unlike 0 and -0. */
const EXACT = /^((nullable|low_cardinality|array)\()*(u?int\d|bool|string|fixed_string|date|decimal|enum|uuid|ipv)/;

/** Columns of an order, taken out of the columns of a chunk. */
export class SortKeys {
	readonly #order: SortDescription;
	readonly #positions: readonly number[];
	readonly #types: readonly (DataType | undefined)[];
	/**
	 * With these keys Proton does not care from which chunk equal rows come, so they are in the order in which a heap has the chunks. That
	 * is so for one key whose type is not one of the most common ones.
	 */
	readonly unordered: boolean;
	/** Rows that are equal in the keys are the same in all columns. */
	readonly haveAll: boolean;

	constructor(order: SortDescription, header: Header) {
		this.#order = order;
		this.#positions = order.map(({ name }) => header.findIndex((column) => column.name === name));
		this.#types = this.#positions.map((position) => header[position]?.type);
		this.haveAll =
			!order.some(({ collator }) => collator) && header.every(({ type }, i) => this.#positions.includes(i) && EXACT.test(type.name));
		const type = this.#types[0]?.id ?? "";
		this.unordered =
			order.length === 1 && !order[0]!.collator && !/^u?int\d|^(bool|float|decimal|date|enum|ip|uuid|string|fixed_)/.test(type);
	}

	get length(): number {
		return this.#order.length;
	}

	of(columns: readonly Column[]): SortKey[] {
		return this.#order.map(({ direction, nullsDirection, collator }, i) => ({
			column: columns[this.#positions[i]!]!,
			direction,
			nullsDirection,
			collator,
			type: this.#types[i],
		}));
	}
}

/** Numbers that sort like the values of one key downwards or upwards, whichever the key asks for. */
function numbersOf(key: SortKey): RadixKeys | undefined {
	if (key.column.kind === "low_cardinality") {
		const { dictionary, indexes } = usedDictionary(key.column as ColumnLowCardinality);
		const ranks = dictionaryRanks(dictionary, key);
		const low = new Uint32Array(indexes.length);
		for (let row = 0; row < low.length; row++) low[row] = ranks[indexes[row]!]!;
		return { low, high: undefined };
	}
	const keys = radixKeys(key.column, key.nullsDirection);
	if (!keys || key.direction > 0) return keys;
	for (let row = 0; row < keys.low.length; row++) keys.low[row]! ^= -1;
	if (keys.high) for (let row = 0; row < keys.high.length; row++) keys.high[row]! ^= -1;
	return keys;
}

/** Sorts all rows by one key if its values can be sorted digit by digit. Rows with equal keys stay in their order. */
function* sortByNumbers(key: SortKey, rows: number): Generator<void, Uint32Array | undefined> {
	const { column } = key;
	const nulls = column instanceof ColumnNullable ? column.nulls : undefined;
	const numbers = numbersOf(nulls ? { ...key, column: (column as ColumnNullable).nested } : key);
	if (!numbers) return undefined;
	yield;
	const order = new Uint32Array(rows);
	let start = 0;
	let end = rows;
	if (nulls) {
		let count = 0;
		for (const isNull of nulls) count += isNull;
		const last = key.nullsDirection > 0 === key.direction > 0;
		let empty = last ? rows - count : 0;
		if (last) end = empty;
		else start = count;
		let filled = start;
		for (let row = 0; row < rows; row++) order[nulls[row] === 0 ? filled++ : empty++] = row;
	} else for (let row = 0; row < rows; row++) order[row] = row;
	yield* radixSortInSteps(order, start, end, numbers);
	return order;
}

/** So many rows are merged without a break. */
const STEP = 1 << 17;

/** Two sorted ranges that lie next to each other, and how far they are merged. */
interface Pair {
	left: number;
	readonly middle: number;
	right: number;
	readonly end: number;
	gallopFrom: number;
}

/** After so many rows in a row from the same range it looks further ahead. */
const GALLOP_FROM = 8;

/** The first place from `start` on whose row does not come before another one, or, if `isAfter`, comes behind it. */
function endOfRun(from: Uint32Array, start: number, end: number, row: number, isAfter: boolean, compare: Compare): number {
	const isBefore = (place: number): boolean => {
		const order = compare(from[place]!, row);
		return order < 0 || (isAfter && order === 0);
	};
	let low = start - 1;
	let high = start;
	for (let step = 1; high < end && isBefore(high); step *= 2) {
		low = high;
		high += step;
	}
	high = Math.min(high, end);
	while (high - low > 1) {
		const middle = (low + high) >> 1;
		if (isBefore(middle)) low = middle;
		else high = middle;
	}
	return high;
}

/** Fills the places `[at, last)` with the next rows of two ranges. */
function mergeSome(from: Uint32Array, pair: Pair, to: Uint32Array, at: number, last: number, compare: Compare): void {
	const { middle, end } = pair;
	let { left, right, gallopFrom } = pair;
	/** Rows that came from the same range one after the other: more than 0 from the left, less from the right. */
	let run = 0;
	while (at < last && left < middle && right < end) {
		if (compare(from[left]!, from[right]!) <= 0) {
			to[at++] = from[left++]!;
			run = run > 0 ? run + 1 : 1;
			if (run < gallopFrom) continue;
			const stop = Math.min(endOfRun(from, left, middle, from[right]!, true, compare), left + last - at);
			if (stop - left < GALLOP_FROM) gallopFrom++;
			else gallopFrom = GALLOP_FROM;
			while (left < stop) to[at++] = from[left++]!;
		} else {
			to[at++] = from[right++]!;
			run = run < 0 ? run - 1 : -1;
			if (-run < gallopFrom) continue;
			const stop = Math.min(endOfRun(from, right, end, from[left]!, false, compare), right + last - at);
			if (stop - right < GALLOP_FROM) gallopFrom++;
			else gallopFrom = GALLOP_FROM;
			while (right < stop) to[at++] = from[right++]!;
		}
		run = 0;
	}
	while (at < last && left < middle) to[at++] = from[left++]!;
	while (at < last && right < end) to[at++] = from[right++]!;
	pair.left = left;
	pair.right = right;
	pair.gallopFrom = gallopFrom;
}

/** Merges two sorted ranges that lie next to each other. The first `limit` rows are enough. */
function* mergeTwo(
	from: Uint32Array,
	start: number,
	middle: number,
	end: number,
	to: Uint32Array,
	limit: number,
	compare: Compare,
): Generator<void, number> {
	const last = Math.min(end, start + limit);
	if (middle < end && middle > start && compare(from[middle - 1]!, from[middle]!) <= 0) {
		to.set(from.subarray(start, last), start);
		return last;
	}
	const pair: Pair = { left: start, middle, right: middle, end, gallopFrom: GALLOP_FROM };
	for (let at = start; at < last; at += STEP) {
		if (at > start) yield;
		mergeSome(from, pair, to, at, Math.min(at + STEP, last), compare);
	}
	return last;
}

/**
 * Merges runs of rows that are sorted already and lie one after the other. `ends` has the end of each run. Rows with equal keys come in
 * the order of their runs. Yields now and then so that the caller can let other work go on; the result is the numbers of the rows.
 */
export function* mergeRuns(keys: readonly SortKey[], ends: readonly number[], limit: number): Generator<void, Uint32Array> {
	const rows = ends[ends.length - 1] ?? 0;
	const most = limit > 0 ? limit : rows;
	const varying = keys.filter(({ column }) => !column.isConst);
	if (varying.length === 1 && rows > 1024) {
		const order = yield* sortByNumbers(varying[0]!, rows);
		if (order) return order.subarray(0, Math.min(rows, most));
	}
	const compare = rowsCompare(varying);
	let from = new Uint32Array(rows);
	for (let row = 0; row < rows; row++) from[row] = row;
	let to = new Uint32Array(rows);
	let runs = ends.map((end, i) => ({ start: i === 0 ? 0 : ends[i - 1]!, end }));
	while (runs.length > 1) {
		const merged: typeof runs = [];
		for (let i = 0; i < runs.length; i += 2) {
			const { start, end } = runs[i]!;
			const next = runs[i + 1];
			if (!next) {
				to.set(from.subarray(start, end), start);
				merged.push({ start, end });
				continue;
			}
			// a run that was cut leaves a gap behind it
			const middle = end;
			if (next.start !== end) from.copyWithin(end, next.start, next.end);
			merged.push({ start, end: yield* mergeTwo(from, start, middle, middle + next.end - next.start, to, most, compare) });
			yield;
		}
		runs = merged;
		[from, to] = [to, from];
	}
	const [run] = runs;
	return run ? from.subarray(run.start, Math.min(run.end, run.start + most)) : from;
}

/** Merges runs as {@link mergeRuns} does, but rows with equal keys come in the order that a heap of all runs gives. */
export function* mergeRunsUnordered(keys: readonly SortKey[], ends: readonly number[], limit: number): Generator<void, Uint32Array> {
	const rows = ends[ends.length - 1] ?? 0;
	const order = new Uint32Array(limit > 0 ? Math.min(limit, rows) : rows);
	const compare = rowsCompare(keys);
	const runs = ends.map((end, i) => ({ at: i === 0 ? 0 : ends[i - 1]!, start: i === 0 ? 0 : ends[i - 1]!, end }));
	const queue = new MergeQueue(runs, (a, b) => compare(a.at, b.at) > 0);
	let count = 0;
	let pause = 1 << 16;
	while (queue.size > 0 && count < order.length) {
		const { top } = queue;
		const next = queue.size > 1 ? queue.second : undefined;
		order[count++] = top.at++;
		if (!next || (top.at < top.end && compare(next.at, top.at) > 0 && compare(top.end - 1, next.start) <= 0)) {
			while (count < order.length && top.at < top.end) order[count++] = top.at++;
		} else {
			while (count < order.length && top.at < top.end && compare(next.at, top.at) > 0) order[count++] = top.at++;
		}
		if (top.at === top.end) queue.remove();
		else queue.update();
		if (count > pause) {
			pause += 1 << 16;
			yield;
		}
	}
	return order;
}

/** Puts columns of several chunks together, one chunk after the other. */
export function concatRows(chunks: readonly { readonly columns: readonly Column[] }[]): Column[] {
	return chunks[0]!.columns.map((_, i) => concatColumns(chunks.map(({ columns }) => columns[i]!)));
}
