import {
	type Column,
	type ColumnArray,
	ColumnLowCardinality,
	ColumnNullable,
	type ColumnString,
	type ColumnTuple,
	ColumnVector,
} from "../../columns/index.ts";
import type { DataType } from "../../types/index.ts";
import type { Collator } from "../descriptions.ts";

/** A column to sort by. */
export interface SortKey {
	readonly column: Column;
	readonly direction: 1 | -1;
	/** 1 if null and nan count as greater than all else, -1 if less. */
	readonly nullsDirection: 1 | -1;
	readonly collator?: Collator | undefined;
	/** Some types with the same kind of column are sorted in different ways. */
	readonly type?: DataType | undefined;
}

/** Less than 0 if row `a` comes before row `b`, more than 0 if after. */
export type Compare = (a: number, b: number) => number;

/** Compares by the rules of a language wherever there are strings inside. */
export function compareCollated(a: Column, i: number, b: Column, j: number, nullsDirection: number, collator: Collator): number {
	switch (a.kind) {
		case "string":
			return collator.compare(a.get(i) as string, b.get(j) as string);
		case "low_cardinality": {
			const [x, y] = [a as ColumnLowCardinality, b as ColumnLowCardinality];
			return compareCollated(x.dictionary, x.indexes[i]!, y.dictionary, y.indexes[j]!, nullsDirection, collator);
		}
		case "nullable": {
			const [x, y] = [a as ColumnNullable, b as ColumnNullable];
			if (x.isNullAt(i) || y.isNullAt(j)) return x.isNullAt(i) && y.isNullAt(j) ? 0 : x.isNullAt(i) ? nullsDirection : -nullsDirection;
			return compareCollated(x.nested, i, y.nested, j, nullsDirection, collator);
		}
		case "tuple": {
			const [x, y] = [a as ColumnTuple, b as ColumnTuple];
			for (let k = 0; k < x.elements.length; k++) {
				const result = compareCollated(x.elements[k]!, i, y.elements[k]!, j, nullsDirection, collator);
				if (result !== 0) return result;
			}
			return 0;
		}
		case "array": {
			const [x, y] = [a as ColumnArray, b as ColumnArray];
			const [from, start] = [x.offsets[i]!, y.offsets[j]!];
			const [length, other] = [x.offsets[i + 1]! - from, y.offsets[j + 1]! - start];
			for (let k = 0; k < Math.min(length, other); k++) {
				const result = compareCollated(x.data, from + k, y.data, start + k, nullsDirection, collator);
				if (result !== 0) return result;
			}
			return Math.sign(length - other);
		}
		default:
			return a.compare(i, b, j, nullsDirection);
	}
}

/** The same column without values that no row has, if there are many of them: parts of a column share its dictionary. */
export function usedDictionary(column: ColumnLowCardinality): ColumnLowCardinality {
	const { dictionary, indexes } = column;
	if (dictionary.size <= 2 * indexes.length) return column;
	const places = new Int32Array(dictionary.size).fill(-1);
	const used = new Uint32Array(indexes.length);
	let count = 0;
	const numbers = indexes.map((index) => {
		if (places[index]! < 0) {
			places[index] = count;
			used[count++] = index;
		}
		return places[index]!;
	});
	return new ColumnLowCardinality(dictionary.gather(used.subarray(0, count)), numbers);
}

/** The place of each value of a dictionary when it is sorted; the same place for equal values. */
export function dictionaryRanks(dictionary: Column, key: Omit<SortKey, "column">): Int32Array {
	const compare = keyCompare({ ...key, column: dictionary });
	const order = Array.from({ length: dictionary.size }, (_, i) => i).sort(compare);
	const ranks = new Int32Array(order.length);
	let rank = 0;
	for (let i = 0; i < order.length; i++) {
		if (i > 0 && compare(order[i - 1]!, order[i]!) !== 0) rank++;
		ranks[order[i]!] = rank;
	}
	return ranks;
}

function compareVector({ kind, data }: ColumnVector, direction: number, nullsDirection: number): Compare {
	if (kind === "f32" || kind === "f64") {
		const numbers = data as Float64Array;
		return (a, b) => {
			const x = numbers[a]!;
			const y = numbers[b]!;
			if (x < y) return -direction;
			if (x > y) return direction;
			if (x === y) return 0;
			const nan = Number.isNaN(x);
			if (nan && Number.isNaN(y)) return 0;
			return nan ? nullsDirection * direction : -nullsDirection * direction;
		};
	}
	if (kind === "i64" || kind === "u64") {
		const words = new Uint32Array(data.buffer, data.byteOffset, data.length * 2);
		const flip = kind === "i64" ? 0x80000000 : 0;
		return (a, b) => {
			const x = (words[2 * a + 1]! ^ flip) >>> 0;
			const y = (words[2 * b + 1]! ^ flip) >>> 0;
			if (x !== y) return x < y ? -direction : direction;
			const low = words[2 * a]!;
			const other = words[2 * b]!;
			return low === other ? 0 : low < other ? -direction : direction;
		};
	}
	const numbers = data as Int32Array;
	return direction > 0 ? (a, b) => numbers[a]! - numbers[b]! : (a, b) => numbers[b]! - numbers[a]!;
}

/** How many bytes all texts have in common at their start. */
export function commonPrefix({ offsets, chars }: Pick<ColumnString, "offsets" | "chars">): number {
	const rows = offsets.length - 1;
	if (rows === 0) return 0;
	const first = offsets[0]!;
	let prefix = offsets[1]! - first;
	for (let row = 1; row < rows && prefix > 0; row++) {
		const start = offsets[row]!;
		const most = Math.min(prefix, offsets[row + 1]! - start);
		let same = 0;
		while (same < most && chars[start + same] === chars[first + same]) same++;
		prefix = same;
	}
	return prefix;
}

/** Leaves out what all texts start with, compares the next four bytes at once and then byte by byte. */
function compareStrings(column: ColumnString, direction: number): Compare {
	const { offsets, chars } = column;
	const rows = offsets.length - 1;
	const prefix = commonPrefix(column);
	const heads = new Uint32Array(rows);
	for (let row = 0; row < rows; row++) {
		const start = offsets[row]! + prefix;
		const size = offsets[row + 1]! - start;
		let head = 0;
		for (let i = 0; i < 4; i++) head = (head << 8) | (i < size ? chars[start + i]! : 0);
		heads[row] = head;
	}
	return (a, b) => {
		const x = heads[a]!;
		const y = heads[b]!;
		if (x !== y) return x < y ? -direction : direction;
		let i = offsets[a]! + prefix;
		let j = offsets[b]! + prefix;
		const left = offsets[a + 1]! - i;
		const right = offsets[b + 1]! - j;
		const end = i + Math.min(left, right);
		for (; i < end; i++, j++) if (chars[i] !== chars[j]) return chars[i]! < chars[j]! ? -direction : direction;
		return left === right ? 0 : left < right ? -direction : direction;
	};
}

/** Compares the rows of one column. */
export function keyCompare(key: SortKey): Compare {
	const { direction, nullsDirection, collator } = key;
	const column = key.column.full();
	if (column.kind === "low_cardinality") {
		const { dictionary, indexes } = usedDictionary(column as ColumnLowCardinality);
		const ranks = dictionaryRanks(dictionary, key);
		return (a, b) => ranks[indexes[a]!]! - ranks[indexes[b]!]!;
	}
	if (column instanceof ColumnNullable) {
		const { nested, nulls } = column;
		const inner = keyCompare({ ...key, column: nested });
		const nullFirst = nullsDirection * direction;
		return (a, b) => {
			if ((nulls[a]! | nulls[b]!) === 0) return inner(a, b);
			return nulls[a] === nulls[b] ? 0 : nulls[a] !== 0 ? nullFirst : -nullFirst;
		};
	}
	if (collator) {
		if (column.kind !== "string") return (a, b) => direction * compareCollated(column, a, column, b, nullsDirection, collator);
		const values = column.toArray() as string[];
		return (a, b) => direction * collator.compare(values[a]!, values[b]!);
	}
	if (column instanceof ColumnVector) return compareVector(column, direction, nullsDirection);
	if (column.kind === "string") return compareStrings(column as ColumnString, direction);
	return (a, b) => direction * column.compare(a, column, b, nullsDirection);
}

/** Compares rows by several columns. */
export function rowsCompare(keys: readonly SortKey[]): Compare {
	const list = keys.filter(({ column }) => !column.isConst).map(keyCompare);
	if (list.length === 1) return list[0]!;
	if (list.length === 2) {
		const [first, second] = list as [Compare, Compare];
		return (a, b) => first(a, b) || second(a, b);
	}
	return (a, b) => {
		for (const compare of list) {
			const result = compare(a, b);
			if (result !== 0) return result;
		}
		return 0;
	};
}

/** Compares a row of one set of columns with a row of another one. */
export function compareAcross(
	a: readonly Column[],
	i: number,
	b: readonly Column[],
	j: number,
	keys: readonly Omit<SortKey, "column">[],
): number {
	for (let k = 0; k < keys.length; k++) {
		const { direction, nullsDirection, collator } = keys[k]!;
		const result = collator ? compareCollated(a[k]!, i, b[k]!, j, nullsDirection, collator) : a[k]!.compare(i, b[k]!, j, nullsDirection);
		if (result !== 0) return result * direction;
	}
	return 0;
}
