import {
	type Column,
	ColumnFixedString,
	ColumnLowCardinality,
	ColumnNullable,
	ColumnString,
	ColumnTuple,
	ColumnVector,
	ColumnWide,
} from "../../columns/index.ts";
import { type Compare, dictionaryRanks, rowsCompare, type SortKey, usedDictionary } from "./compare.ts";
import { type RadixKeys, radixKeys, radixSort } from "./radix.ts";

/** Ranges of up to this many rows are sorted by comparing. */
const SMALL = 48;
/** Strings are compared from here on if their first bytes are all the same. */
const LONGEST_PREFIX = 128;

/** Strings whose bytes are sorted eight at a time. */
interface Texts {
	readonly offsets: ArrayLike<number>;
	readonly chars: Uint8Array;
	readonly direction: 1 | -1;
}

/** One thing to sort by: numbers, strings, or what can only be compared. */
interface Step {
	/** Number of the key. */
	readonly key: number;
	readonly by: { readonly numbers: RadixKeys } | { readonly texts: Texts } | { readonly compare: Compare };
	/** Rows without a value, which are equal to each other. */
	readonly nulls: Uint8Array | undefined;
}

function inverted({ low, high }: RadixKeys): RadixKeys {
	for (let i = 0; i < low.length; i++) low[i] = ~low[i]!;
	if (high) for (let i = 0; i < high.length; i++) high[i] = ~high[i]!;
	return { low, high };
}

function wideSteps({ data, words, signed }: ColumnWide): RadixKeys[] {
	const source = new Uint32Array(data.buffer, data.byteOffset, data.length * 2);
	const rows = data.length / words;
	const result: RadixKeys[] = [];
	for (let word = words - 1; word >= 0; word--) {
		const flip = signed && word === words - 1 ? 0x80000000 : 0;
		const [low, high] = [new Uint32Array(rows), new Uint32Array(rows)];
		for (let row = 0, at = 2 * word; row < rows; row++, at += 2 * words) {
			low[row] = source[at]!;
			high[row] = source[at + 1]! ^ flip;
		}
		result.push({ low, high });
	}
	return result;
}

function offsetsOf({ width, size }: ColumnFixedString): Uint32Array {
	const offsets = new Uint32Array(size + 1);
	for (let row = 1; row <= size; row++) offsets[row] = row * width;
	return offsets;
}

/** The keys of numbers, with the same one for both zeros. */
function plainKeys(column: Column, nullsDirection: number): RadixKeys | undefined {
	const keys = radixKeys(column, nullsDirection);
	if (!keys || !(column instanceof ColumnVector) || (column.kind !== "f32" && column.kind !== "f64")) return keys;
	const { low, high } = keys;
	const numbers = column.data as Float64Array;
	for (let row = 0; row < low.length; row++) {
		if (numbers[row] !== 0) continue;
		low[row] = high ? 0 : 0x80000000;
		if (high) high[row] = 0x80000000;
	}
	return keys;
}

/** What to sort by for a column, the most important first. */
function* stepsOf(key: SortKey, nulls?: Uint8Array): Generator<Omit<Step, "key">> {
	const column: Column = key.column.full();
	const { direction, nullsDirection } = key;
	if (key.collator) yield { by: { compare: rowsCompare([key]) }, nulls };
	else if (column instanceof ColumnNullable) {
		const hasNulls = column.nulls.includes(1);
		if (hasNulls) {
			const isLast = nullsDirection * direction > 0;
			const low = new Uint32Array(column.nulls);
			if (!isLast) for (let row = 0; row < low.length; row++) low[row]! ^= 1;
			yield { by: { numbers: { low, high: undefined } }, nulls };
		}
		yield* stepsOf({ ...key, column: column.nested }, hasNulls ? column.nulls : undefined);
	} else if (column instanceof ColumnTuple) {
		for (const element of column.elements) yield* stepsOf({ ...key, column: element }, nulls);
	} else if (column instanceof ColumnLowCardinality) {
		const { dictionary, indexes } = usedDictionary(column);
		if (dictionary.size === 1) return;
		const ranks = dictionaryRanks(dictionary, key);
		const low = new Uint32Array(indexes.length);
		for (let row = 0; row < low.length; row++) low[row] = ranks[indexes[row]!]!;
		yield { by: { numbers: { low, high: undefined } }, nulls };
	} else if (column instanceof ColumnWide) {
		for (const numbers of wideSteps(column)) yield { by: { numbers: direction < 0 ? inverted(numbers) : numbers }, nulls };
	} else if (column instanceof ColumnString || column instanceof ColumnFixedString) {
		const offsets = column instanceof ColumnString ? column.offsets : offsetsOf(column);
		yield { by: { texts: { offsets, chars: column.chars, direction } }, nulls };
	} else {
		const numbers = plainKeys(column, nullsDirection);
		if (numbers) yield { by: { numbers: direction < 0 ? inverted(numbers) : numbers }, nulls };
		else yield { by: { compare: rowsCompare([key]) }, nulls };
	}
}

/** The least number and the bits that the others need on top of it. */
function rangeOf(numbers: Uint32Array): { readonly least: number; readonly bits: number } {
	let least = numbers[0]!;
	let most = least;
	for (let row = 1; row < numbers.length; row++) {
		const value = numbers[row]!;
		if (value < least) least = value;
		else if (value > most) most = value;
	}
	return { least, bits: 32 - Math.clz32(most - least) };
}

/** Numbers of steps in a row that need few bits become one number, so that all of them are sorted at the same time. */
function packed(steps: readonly Step[]): Step[] {
	const result: Step[] = [];
	for (let i = 0; i < steps.length; ) {
		const first = steps[i]!;
		const parts: { readonly numbers: Uint32Array; readonly least: number; readonly bits: number }[] = [];
		let left = 32;
		for (; i < steps.length; i++) {
			const { by, nulls } = steps[i]!;
			if (!("numbers" in by) || nulls || by.numbers.high) break;
			const range = rangeOf(by.numbers.low);
			if (range.bits > left) break;
			left -= range.bits;
			parts.push({ numbers: by.numbers.low, ...range });
		}
		if (parts.length < 2) {
			result.push(first);
			if (parts.length === 0) i++;
			continue;
		}
		const low = new Uint32Array(parts[0]!.numbers.length);
		for (const { numbers, least, bits } of parts) {
			// Nothing is there yet if a number needs all bits, since shifts by 32 do nothing.
			for (let row = 0; row < low.length; row++) low[row] = (low[row]! << bits) | (numbers[row]! - least);
		}
		result.push({ key: first.key, by: { numbers: { low, high: undefined } }, nulls: undefined });
	}
	return result;
}

/** Goes through the rows as they are and marks those that are equal to the one before. Nothing if one of them comes too early. */
function marks({ by, nulls }: Step, rows: number, before: Uint8Array | undefined): { equal: Uint8Array; count: number } | undefined {
	const equal = new Uint8Array(rows);
	let count = 0;
	if ("numbers" in by) {
		const { low, high } = by.numbers;
		for (let row = 1; row < rows; row++) {
			if (before && before[row] === 0) continue;
			if (!nulls || nulls[row] === 0) {
				if (high && high[row - 1] !== high[row]) {
					if (high[row - 1]! > high[row]!) return undefined;
					continue;
				}
				if (low[row - 1]! > low[row]!) return undefined;
				if (low[row - 1] !== low[row]) continue;
			}
			equal[row] = 1;
			count++;
		}
		return { equal, count };
	}
	const compare = "texts" in by ? textCompare(by.texts) : by.compare;
	for (let row = 1; row < rows; row++) {
		if (before && before[row] === 0) continue;
		const order = nulls && nulls[row] !== 0 ? 0 : compare(row - 1, row);
		if (order > 0) return undefined;
		if (order === 0) {
			equal[row] = 1;
			count++;
		}
	}
	return { equal, count };
}

function textCompare({ offsets, chars, direction }: Texts): Compare {
	return (a, b) => {
		let i = offsets[a]!;
		let j = offsets[b]!;
		const sizes = offsets[a + 1]! - i - (offsets[b + 1]! - j);
		const end = sizes < 0 ? offsets[a + 1]! : i + offsets[b + 1]! - j;
		for (; i < end; i++, j++) if (chars[i] !== chars[j]) return direction * (chars[i]! - chars[j]!);
		return direction * sizes;
	};
}

/** Eight bytes of strings from `skip` on as numbers. */
function textNumbers({ offsets, chars, direction }: Texts, order: Uint32Array, from: number, to: number, skip: number): RadixKeys {
	const [low, high] = [new Uint32Array(to - from), new Uint32Array(to - from)];
	for (let i = from; i < to; i++) {
		const row = order[i]!;
		const start = offsets[row]! + skip;
		const end = offsets[row + 1]!;
		if (start + 8 <= end) {
			high[i - from] = (chars[start]! << 24) | (chars[start + 1]! << 16) | (chars[start + 2]! << 8) | chars[start + 3]!;
			low[i - from] = (chars[start + 4]! << 24) | (chars[start + 5]! << 16) | (chars[start + 6]! << 8) | chars[start + 7]!;
			continue;
		}
		for (let at = start, shift = 24; at < end; at++, shift -= 8) {
			if (shift >= 0) high[i - from]! |= chars[at]! << shift;
			else low[i - from]! |= chars[at]! << (shift + 32);
		}
	}
	return direction < 0 ? inverted({ low, high }) : { low, high };
}

class StableSort {
	readonly #keys: readonly SortKey[];
	readonly #steps: readonly Step[];
	readonly #order: Uint32Array;
	/** Compares by the keys from one on. */
	readonly #compares: Compare[] = [];
	/** Equal rows make the order useless, so nothing more is done when some are found. */
	readonly #isStrict: boolean;
	/** There are rows that are equal in all keys. */
	hasTies = false;

	constructor(keys: readonly SortKey[], steps: readonly Step[], order: Uint32Array, isStrict: boolean) {
		this.#keys = keys;
		this.#steps = steps;
		this.#order = order;
		this.#isStrict = isStrict;
	}

	/** The rest of a key and what comes after it. The rows are the same in what was compared already. */
	#compareFrom({ key }: Step): Compare {
		return (this.#compares[key] ??= rowsCompare(this.#keys.slice(key)));
	}

	/** Sorts a range of rows that are equal in all steps before this one. For strings, `skip` bytes are the same too. */
	sort(from: number, to: number, index: number, skip = 0): void {
		if (to - from < 2 || (this.hasTies && this.#isStrict)) return;
		if (index === this.#steps.length) {
			this.hasTies = true;
			return;
		}
		const step = this.#steps[index]!;
		const { by, nulls } = step;
		const order = this.#order;
		if (to - from <= SMALL) this.#insert(from, to, this.#compareFrom(step));
		else if (nulls && nulls[order[from]!] !== 0) this.sort(from, to, index + 1);
		else if ("compare" in by || skip >= LONGEST_PREFIX) this.#compare(from, to, this.#compareFrom(step));
		else if ("texts" in by) {
			const numbers = textNumbers(by.texts, order, from, to, skip);
			this.#byNumbers(from, to, numbers, (start, end) => {
				const { offsets } = by.texts;
				const sizeAt = (place: number): number => offsets[order[place]! + 1]! - offsets[order[place]!]!;
				const size = sizeAt(start);
				let isSame = true;
				let longest = size;
				for (let i = start + 1; i < end; i++) {
					const other = sizeAt(i);
					if (other !== size) isSame = false;
					if (other > longest) longest = other;
				}
				if (longest > skip + 8) this.sort(start, end, index, skip + 8);
				else if (isSame) this.sort(start, end, index + 1);
				else this.#compare(start, end, this.#compareFrom(step));
			});
		} else {
			const { low, high } = by.numbers;
			const isWhole = index === 0 && to - from === order.length;
			const pick = (source: Uint32Array): Uint32Array => {
				if (isWhole) return source;
				const picked = new Uint32Array(to - from);
				for (let i = from; i < to; i++) picked[i - from] = source[order[i]!]!;
				return picked;
			};
			this.#byNumbers(from, to, { low: pick(low), high: high && pick(high) }, (start, end) => this.sort(start, end, index + 1));
		}
	}

	/** Sorts by the numbers for each place of a range, and gives the places with the same numbers to `next`. */
	#byNumbers(from: number, to: number, { low, high }: RadixKeys, next: (start: number, end: number) => void): void {
		const size = to - from;
		const places = new Uint32Array(size);
		for (let i = 0; i < size; i++) places[i] = i;
		radixSort(places, 0, size, { low, high });
		const rows = this.#order.slice(from, to);
		for (let i = 0; i < size; i++) this.#order[from + i] = rows[places[i]!]!;
		let start = 0;
		for (let i = 1; i <= size; i++) {
			if (i < size) {
				const [a, b] = [places[start]!, places[i]!];
				if (low[a] === low[b] && (!high || high[a] === high[b])) continue;
			}
			if (i - start > 1) next(from + start, from + i);
			start = i;
		}
	}

	#insert(from: number, to: number, compare: Compare): void {
		const order = this.#order;
		for (let i = from + 1; i < to; i++) {
			const row = order[i]!;
			let place = i;
			for (; place > from; place--) {
				const result = compare(order[place - 1]!, row);
				if (result === 0) this.hasTies = true;
				if (result <= 0) break;
				order[place] = order[place - 1]!;
			}
			order[place] = row;
		}
	}

	#compare(from: number, to: number, compare: Compare): void {
		const order = this.#order;
		const check: Compare = (a, b) => {
			const result = compare(a, b);
			if (result !== 0) return result;
			this.hasTies = true;
			return a - b;
		};
		let row = from + 1;
		while (row < to && check(order[row - 1]!, order[row]!) <= 0) row++;
		if (row < to) order.subarray(from, to).sort(check);
	}
}

interface Order {
	/** Nothing if the rows are in order already. */
	readonly order: Uint32Array | undefined;
	/** There are rows that are equal in all keys. */
	readonly hasTies: boolean;
}

/** `isStrict` stops at the first rows that are found to be equal. */
function orderOf(keys: readonly SortKey[], rows: number, isStrict: boolean): Order {
	const list = keys.filter(({ column }) => !column.isConst);
	const steps: Step[] = [];
	let equal: Uint8Array | undefined;
	let isSorted = true;
	for (const [key, sortKey] of list.entries()) {
		for (const one of stepsOf(sortKey)) {
			const step = { key, ...one };
			steps.push(step);
			if (!isSorted) continue;
			const found = marks(step, rows, equal);
			if (found?.count === 0) return { order: undefined, hasTies: false };
			if (found) equal = found.equal;
			else isSorted = false;
		}
	}
	if (isSorted) return { order: undefined, hasTies: rows > 1 };
	const order = new Uint32Array(rows);
	for (let row = 0; row < rows; row++) order[row] = row;
	const sort = new StableSort(list, packed(steps), order, isStrict);
	sort.sort(0, rows, 0);
	return { order, hasTies: sort.hasTies };
}

/** The rows in the order of some keys, equal ones as they were before. Nothing if they are in order already. */
export function stableOrder(keys: readonly SortKey[], rows: number): Uint32Array | undefined {
	return orderOf(keys, rows, false).order;
}

/** The rows in the order of some keys if no two of them are equal, else nothing. */
export function strictOrder(keys: readonly SortKey[], rows: number): Uint32Array | undefined {
	const { order, hasTies } = orderOf(keys, rows, true);
	return hasTies ? undefined : (order ?? new Uint32Array(rows).map((_, row) => row));
}
