import { type Column, ColumnVector } from "../../columns/index.ts";

/** Numbers of 32 or 64 bits without sign that are in the same order as the values of a column. */
export interface RadixKeys {
	readonly low: Uint32Array;
	/** The upper halves, if there are any that differ. */
	readonly high: Uint32Array | undefined;
}

/** Turns the bits of a float around so that they compare like numbers without sign. */
function floatKeys(words: Uint32Array, values: ArrayLike<number>, wide: boolean, nullsDirection: number): RadixKeys {
	const rows = values.length;
	const low = new Uint32Array(rows);
	const high = wide ? new Uint32Array(rows) : undefined;
	const nan = nullsDirection > 0 ? 0xffffffff : 0;
	for (let row = 0; row < rows; row++) {
		const isNan = Number.isNaN(values[row]!);
		const top = wide ? words[2 * row + 1]! : words[row]!;
		const mask = top & 0x80000000 ? 0xffffffff : 0;
		const upper = isNan ? nan : (top ^ (mask | 0x80000000)) >>> 0;
		if (high) {
			high[row] = upper;
			low[row] = isNan ? nan : (words[2 * row]! ^ mask) >>> 0;
		} else low[row] = upper;
	}
	return { low, high };
}

/** The keys of a column of numbers of up to 64 bits; nothing for other columns. With `both`, upper halves are there even if all are the same. */
export function radixKeys(column: Column, nullsDirection: number, both = false): RadixKeys | undefined {
	if (!(column instanceof ColumnVector)) return undefined;
	const { kind, data } = column;
	const rows = data.length;
	if (kind === "f64" || kind === "f32") {
		const wide = kind === "f64";
		return floatKeys(new Uint32Array(data.buffer, data.byteOffset, wide ? 2 * rows : rows), data as Float64Array, wide, nullsDirection);
	}
	const low = new Uint32Array(rows);
	if (kind === "i64" || kind === "u64") {
		const words = new Uint32Array(data.buffer, data.byteOffset, 2 * rows);
		const high = new Uint32Array(rows);
		const flip = kind === "i64" ? 0x80000000 : 0;
		let same = true;
		for (let row = 0; row < rows; row++) {
			low[row] = words[2 * row]!;
			high[row] = words[2 * row + 1]! ^ flip;
			if (high[row] !== high[0]) same = false;
		}
		return { low, high: same && !both ? undefined : high };
	}
	const numbers = data as Int32Array;
	const flip = kind === "i32" ? 0x80000000 : kind === "i16" ? 0x8000 : kind === "i8" ? 0x80 : 0;
	const mask = kind === "i32" || kind === "u32" ? 0xffffffff : kind === "i16" || kind === "u16" ? 0xffff : 0xff;
	for (let row = 0; row < rows; row++) low[row] = (numbers[row]! & mask) ^ flip;
	return { low, high: undefined };
}

/** Up to this many rows are sorted by comparing. */
const FEW = 32;
/** The most bits of a digit. */
const DIGIT = 11;
/** So many bits more than rows need are looked at, so that few rows are the same in them. */
const SPARE_BITS = 4;

/** Rows and what they are sorted by. Smaller ranges share one, since new arrays cost time. */
interface Lane {
	readonly keys: Uint32Array;
	readonly rows: Uint32Array;
}

const KEPT = 1 << 17;
const makeLane = (size: number): Lane => ({ keys: new Uint32Array(size), rows: new Uint32Array(size) });
let kept: readonly [Lane, Lane] | undefined;

function lanesFor(size: number): readonly [Lane, Lane] {
	if (size > KEPT) return [makeLane(size), makeLane(size)];
	kept ??= [makeLane(KEPT), makeLane(KEPT)];
	return kept;
}

/** Sorts rows by the lowest `bits` of their keys, and gives the lane that has the result. */
function sortLane([first, second]: readonly [Lane, Lane], size: number, bits: number): Lane {
	const passes = Math.ceil(bits / DIGIT);
	const digit = Math.ceil(bits / passes);
	const mask = (1 << digit) - 1;
	let [from, to] = [first, second];
	for (let shift = 0; shift < bits; shift += digit) {
		const { keys, rows } = from;
		const places = new Uint32Array(mask + 1);
		for (let i = 0; i < size; i++) places[(keys[i]! >>> shift) & mask]!++;
		for (let value = 0, sum = 0; value <= mask; value++) {
			const count = places[value]!;
			places[value] = sum;
			sum += count;
		}
		const { keys: newKeys, rows: newRows } = to;
		for (let i = 0; i < size; i++) {
			const key = keys[i]!;
			const place = places[(key >>> shift) & mask]!++;
			newKeys[place] = key;
			newRows[place] = rows[i]!;
		}
		[from, to] = [to, from];
	}
	return from;
}

/** A number whose lowest `bits` are set. */
const lowest = (bits: number): number => (bits === 32 ? -1 : (1 << bits) - 1);

/** The range from the lowest to the highest bit that is set. */
function differing(word: number): { readonly shift: number; readonly bits: number } {
	if (word === 0) return { shift: 0, bits: 0 };
	const shift = 31 - Math.clz32(word & -word);
	return { shift, bits: 32 - Math.clz32(word) - shift };
}

function insertionSort(order: Uint32Array, begin: number, end: number, { low, high }: RadixKeys): void {
	for (let i = begin + 1; i < end; i++) {
		const row = order[i]!;
		const [bottom, top] = [low[row]!, high ? high[row]! : 0];
		let place = i;
		for (; place > begin; place--) {
			const other = order[place - 1]!;
			const above = high ? high[other]! : 0;
			if (above < top || (above === top && low[other]! <= bottom)) break;
			order[place] = other;
		}
		order[place] = row;
	}
}

/**
 * Sorts the rows at the places `[begin, end)` of `order` upwards. Rows with equal keys stay in their order. Only the highest bits that
 * differ are sorted digit by digit; the few rows that are the same in them are looked at once more.
 */
export function radixSort(order: Uint32Array, begin: number, end: number, keys: RadixKeys): void {
	const size = end - begin;
	if (size <= FEW) {
		insertionSort(order, begin, end, keys);
		return;
	}
	const { low, high } = keys;
	const first = order[begin]!;
	let bottom = 0;
	let top = 0;
	for (let i = begin; i < end; i++) bottom |= low[order[i]!]! ^ low[first]!;
	if (high) for (let i = begin; i < end; i++) top |= high[order[i]!]! ^ high[first]!;
	const below = differing(bottom);
	const above = differing(top);
	const width = above.bits + below.bits;
	if (width === 0) return;
	const passes = Math.ceil((32 - Math.clz32(size) + SPARE_BITS) / DIGIT);
	const bits = Math.min(32, width, passes * DIGIT);
	const dropped = width - bits;

	const lanes = lanesFor(size);
	const { keys: tops, rows } = lanes[0];
	for (let i = 0; i < size; i++) rows[i] = order[begin + i]!;
	if (dropped >= below.bits) {
		const shift = above.shift + dropped - below.bits;
		const mask = lowest(bits);
		for (let i = 0; i < size; i++) tops[i] = (high![rows[i]!]! >>> shift) & mask;
	} else {
		const shift = below.shift + dropped;
		const kept = below.bits - dropped;
		const mask = lowest(kept);
		for (let i = 0; i < size; i++) tops[i] = (low[rows[i]!]! >>> shift) & mask;
		const highMask = lowest(above.bits);
		if (above.bits > 0) for (let i = 0; i < size; i++) tops[i]! |= ((high![rows[i]!]! >>> above.shift) & highMask) << kept;
	}

	const sorted = sortLane(lanes, size, bits);
	for (let i = 0; i < size; i++) order[begin + i] = sorted.rows[i]!;
	if (dropped === 0) return;
	const same: number[] = [];
	for (let i = 1, start = 0; i <= size; i++) {
		if (i < size && sorted.keys[i] === sorted.keys[start]) continue;
		if (i - start > 1) same.push(begin + start, begin + i);
		start = i;
	}
	for (let i = 0; i < same.length; i += 2) radixSort(order, same[i]!, same[i + 1]!, keys);
}
