import { type Column, type ColumnLowCardinality, ColumnNullable, type ColumnTuple } from "../../columns/index.ts";
import type { NullableType, TupleType } from "../../types/index.ts";
import { type Compare, dictionaryRanks, keyCompare, type SortKey, usedDictionary } from "./compare.ts";
import { radixKeys, radixSort } from "./radix.ts";
import { stableOrder, strictOrder } from "./stable.ts";
import { firstRows } from "./top.ts";
import { partialSort, trySort, unstableSort } from "./unstable.ts";

/** Columns of numbers from this size on are sorted digit by digit. */
const RADIX_FROM = 256;

/** From this number of rows on, it is worth to find out first if all rows are different. */
const STRICT_FROM = 1024;

/** Rows with equal keys. */
export interface Ties {
	/** Some came, which is noted for the blocks that follow. */
	seen?: boolean;
	/** They are the same in all columns, so their order does not matter. */
	readonly areSame?: boolean;
}

/** Places `[from, to)` whose rows are equal so far. */
type Range = readonly [from: number, to: number];

function identity(rows: number): Uint32Array {
	const order = new Uint32Array(rows);
	for (let i = 0; i < rows; i++) order[i] = i;
	return order;
}

/**
 * Sorts places `[from, to)` by one column in the way in which Proton does it for its type. `whole` says that these are all rows, which are
 * in their first order.
 */
function sortRange(key: SortKey, compare: Compare, order: Uint32Array, from: number, to: number, whole = false): void {
	const less = (a: number, b: number): boolean => compare(a, b) < 0;
	const keys = to - from >= RADIX_FROM && key.type?.id !== "ipv4" ? radixKeys(key.column, key.nullsDirection) : undefined;
	const isWideDecimal = !whole && to - from >= RADIX_FROM && (key.type?.id === "decimal128" || key.type?.id === "decimal256");
	if (!keys && !isWideDecimal) {
		unstableSort(order, from, to, less);
		return;
	}
	if (trySort(order, from, to, less)) return;
	if (whole) for (let row = 0; row < to; row++) order[row] = row;
	if (keys) radixSort(order, from, to, keys);
	else order.subarray(from, to).sort((a, b) => key.direction * compare(a, b));
	if (key.direction < 0) order.subarray(from, to).reverse();
}

/** Moves nulls to one end of a range. The order of other rows does not change, but that of nulls may. Returns where the nulls begin or end. */
function moveNulls(nulls: Uint8Array, order: Uint32Array, from: number, to: number, last: boolean, limit: number): number {
	if (last) {
		let read = from;
		while (read < limit && nulls[order[read]!] === 0) read++;
		let write = read++;
		for (; read < to && write < limit; read++) {
			const row = order[read]!;
			if (nulls[row] !== 0) continue;
			order[read] = order[write]!;
			order[write++] = row;
		}
		return Math.min(write, to);
	}
	let read = to - 1;
	while (read >= from && nulls[order[read]!] === 0) read--;
	let write = read--;
	for (; read >= from && write >= from; read--) {
		const row = order[read]!;
		if (nulls[row] !== 0) continue;
		order[read] = order[write]!;
		order[write--] = row;
	}
	return write + 1;
}

function nestedKey(key: SortKey, column: ColumnNullable): SortKey {
	return { ...key, column: column.nested, type: (key.type as NullableType | undefined)?.nested };
}

const nullsLast = ({ direction, nullsDirection }: SortKey): boolean => nullsDirection > 0 === direction > 0;

/** Ranges of rows that are equal in all columns so far are sorted by one more column. Gives the ranges that are left. */
function sortRanges(key: SortKey, order: Uint32Array, ranges: readonly Range[], limit: number): Range[] {
	if (ranges.length === 0) return [];
	const { column } = key;
	if (column.isConst || column.kind === "nothing") return [...ranges];
	if (column instanceof ColumnNullable) {
		const last = nullsLast(key);
		const filled: Range[] = [];
		const empty: Range[] = [];
		for (const [from, to] of ranges) {
			if (limit > 0 && from > limit) break;
			const edge = moveNulls(column.nulls, order, from, to, last, to);
			if (last) {
				if (from !== edge) filled.push([from, edge]);
				if (edge !== to) empty.push([edge, to]);
			} else {
				if (edge - 1 !== to) filled.push([edge, to]);
				if (from !== edge - 1) empty.push([from, edge]);
			}
		}
		const rest = sortRanges(nestedKey(key, column), order, filled, limit);
		return last || empty.length === 0 ? [...rest, ...empty] : [...empty, ...rest];
	}
	if (column.kind === "tuple") {
		let rest: Range[] = [...ranges];
		for (const [i, element] of (column as ColumnTuple).elements.entries()) {
			while (rest.length > 0 && limit > 0 && limit <= rest[rest.length - 1]![0]) rest.pop();
			rest = sortRanges({ ...key, column: element, type: (key.type as TupleType | undefined)?.elements[i] }, order, rest, limit);
			if (rest.length === 0) break;
		}
		return rest;
	}
	const compare = keyCompare(key);
	if (limit >= column.size || limit > ranges[ranges.length - 1]![1]) limit = 0;
	const result: Range[] = [];
	const split = (from: number, to: number): number => {
		let first = from;
		for (let i = from + 1; i < to; i++) {
			if (compare(order[i]!, order[first]!) === 0) continue;
			if (i - first > 1) result.push([first, i]);
			first = i;
		}
		return first;
	};
	const whole = limit > 0 ? ranges.length - 1 : ranges.length;
	for (const [from, to] of ranges.slice(0, whole)) {
		sortRange(key, compare, order, from, to);
		const first = split(from, to);
		if (to - first > 1) result.push([first, to]);
	}
	if (limit > 0) {
		const [from, to] = ranges[whole]!;
		if (limit < from || limit > to) return result;
		partialSort(order, from, limit, to, (a, b) => compare(a, b) < 0);
		const first = split(from, limit);
		let end = limit;
		for (let i = limit; i < to; i++) {
			if (compare(order[i]!, order[first]!) !== 0) continue;
			const row = order[i]!;
			order[i] = order[end]!;
			order[end++] = row;
		}
		if (end - first > 1) result.push([first, end]);
	}
	return result;
}

/** Rows with equal values stay in their order here. */
function sortDictionary(column: ColumnLowCardinality, key: SortKey): Uint32Array {
	const { dictionary, indexes } = usedDictionary(column);
	const ranks = dictionaryRanks(dictionary, key);
	const starts = new Uint32Array(dictionary.size + 1);
	for (const index of indexes) starts[ranks[index]! + 1]!++;
	for (let i = 1; i < starts.length; i++) starts[i]! += starts[i - 1]!;
	const order = new Uint32Array(indexes.length);
	for (let row = 0; row < order.length; row++) order[starts[ranks[indexes[row]!]!]!++] = row;
	return order;
}

function sortOne(key: SortKey, rows: number, limit: number): Uint32Array {
	const { column } = key;
	if (limit >= rows) limit = 0;
	if (column.kind === "low_cardinality") return sortDictionary(column as ColumnLowCardinality, key);
	if (column instanceof ColumnNullable) {
		const order = sortOne(nestedKey(key, column), rows, 0);
		moveNulls(column.nulls, order, 0, rows, nullsLast(key), limit || rows);
		return order;
	}
	const order = identity(rows);
	if (column.kind === "nothing") return order;
	if (column.kind === "tuple") {
		sortRanges(key, order, [[0, rows]], limit);
		return order;
	}
	const compare = keyCompare(key);
	if (limit > 0) partialSort(order, 0, limit, rows, (a, b) => compare(a, b) < 0);
	else sortRange(key, compare, order, 0, rows, true);
	return order;
}

/**
 * The numbers of rows in sorted order. With a `limit` only that many are given, except 0, which means all. The order of rows with equal
 * keys is that of Proton for a block. Nothing if all columns are constant, so that rows stay as they are. `count` is the number of keys if
 * constant ones are not among `keys`: with a single key equal rows get another order. If all rows are different there is only one order, which
 * a quicker way of sorting finds. That is not tried again after `ties` were seen, unless their order does not matter.
 */
export function sortPermutation(
	keys: readonly SortKey[],
	rows: number,
	limit = 0,
	count = keys.length,
	ties: Ties = {},
): Uint32Array | undefined {
	let list = keys.filter(({ column }) => !column.isConst);
	if (list.length === 0) return undefined;
	const first = limit > 0 ? firstRows(list, rows, limit) : undefined;
	if (first) return first;
	list = list.map((key) => (key.column.kind === "late" ? { ...key, column: key.column.full() } : key));
	const isWhole = limit === 0 || limit >= rows;
	if (isWhole && (ties.areSame || !ties.seen) && rows >= STRICT_FROM && (list.length > 1 || list[0]!.column.kind === "string")) {
		if (ties.areSame) return stableOrder(list, rows);
		const strict = strictOrder(list, rows);
		if (strict) return strict;
		ties.seen = true;
	}
	let order: Uint32Array;
	if (count === 1) order = sortOne(list[0]!, rows, limit);
	else {
		order = identity(rows);
		if (limit >= rows) limit = 0;
		let ranges: Range[] = [[0, rows]];
		for (const key of list) {
			while (ranges.length > 0 && limit > 0 && limit <= ranges[ranges.length - 1]![0]) ranges.pop();
			if (ranges.length === 0) break;
			ranges = sortRanges(key, order, ranges, limit);
		}
	}
	return limit > 0 && limit < rows ? order.subarray(0, limit) : order;
}

/** Sorts columns by some of them. */
export function sortColumns(columns: readonly Column[], keys: readonly SortKey[], rows: number, limit = 0): readonly Column[] {
	const order = sortPermutation(keys, rows, limit);
	return order ? columns.map((column) => column.gather(order)) : columns;
}
