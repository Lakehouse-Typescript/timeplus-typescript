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
/** Up to this many rows it does not pay to look at more bits, since that takes larger tables. */
const SMALL = 1 << 12;

/** Rows and what they are sorted by. Smaller ranges share one, since new arrays cost time. */
interface Lane {
	readonly keys: Uint32Array;
	readonly rows: Uint32Array;
}

const KEPT = 1 << 17;
const makeLane = (size: number): Lane => ({ keys: new Uint32Array(size), rows: new Uint32Array(size) });
let kept: readonly [Lane, Lane] | undefined;
const keptPlaces = new Uint32Array(1 << DIGIT);

function lanesFor(size: number): readonly [Lane, Lane] {
	if (size > KEPT) return [makeLane(size), makeLane(size)];
	kept ??= [makeLane(KEPT), makeLane(KEPT)];
	return kept;
}

/** More rows than this are looked at in several steps, and others can have a turn in between. */
const STEP = 1 << 20;

function countDigits({ keys }: Lane, from: number, to: number, shift: number, places: Uint32Array): void {
	const mask = places.length - 1;
	for (let i = from; i < to; i++) places[(keys[i]! >>> shift) & mask]!++;
}

/** Puts rows at the next places of their digits. */
function moveRows({ keys, rows }: Lane, from: number, to: number, shift: number, places: Uint32Array, lane: Lane): void {
	const { keys: newKeys, rows: newRows } = lane;
	const mask = places.length - 1;
	for (let i = from; i < to; i++) {
		const key = keys[i]!;
		const place = places[(key >>> shift) & mask]!++;
		newKeys[place] = key;
		newRows[place] = rows[i]!;
	}
}

/** Sorts rows by the lowest `bits` of their keys, and gives the lane that has the result. */
function* sortLane([first, second]: readonly [Lane, Lane], size: number, bits: number): Generator<void, Lane> {
	const passes = Math.ceil(bits / DIGIT);
	const digit = Math.ceil(bits / passes);
	let [from, to] = [first, second];
	for (let shift = 0; shift < bits; shift += digit) {
		const places = size > KEPT ? new Uint32Array(1 << digit) : keptPlaces.subarray(0, 1 << digit).fill(0);
		for (let start = 0; start < size; start += STEP) {
			countDigits(from, start, Math.min(start + STEP, size), shift, places);
			if (size > STEP) yield;
		}
		for (let value = 0, sum = 0; value < places.length; value++) {
			const count = places[value]!;
			places[value] = sum;
			sum += count;
		}
		for (let start = 0; start < size; start += STEP) {
			moveRows(from, start, Math.min(start + STEP, size), shift, places, to);
			if (size > STEP) yield;
		}
		[from, to] = [to, from];
	}
	return from;
}

/** A number whose lowest `bits` are set. */
const lowest = (bits: number): number => (bits === 32 ? -1 : (1 << bits) - 1);

interface Differing {
	readonly shift: number;
	readonly bits: number;
}

/** The range from the lowest to the highest bit that is set. */
function differing(word: number): Differing {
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

/** The bits in which some of the rows at the places `[from, to)` are not like `first`. */
function differingBits(order: Uint32Array, from: number, to: number, words: Uint32Array, first: number): number {
	let bits = 0;
	for (let i = from; i < to; i++) bits |= words[order[i]!]! ^ first;
	return bits;
}

/** Whether the keys of the rows at the places `[from, to)` go upwards. */
function isUpwards(order: Uint32Array, from: number, to: number, { low, high }: RadixKeys): boolean {
	let bottom = low[order[from]!]!;
	let top = high ? high[order[from]!]! : 0;
	for (let i = from + 1; i < to; i++) {
		const row = order[i]!;
		const [lower, upper] = [low[row]!, high ? high[row]! : 0];
		if (upper < top || (upper === top && lower < bottom)) return false;
		bottom = lower;
		top = upper;
	}
	return true;
}

/** Some bits of 64: `kept` of the lower word from `below` on, and in front of them those of the upper word from `above` on. */
interface Bits {
	readonly below: number;
	readonly kept: number;
	readonly above: number;
	readonly lowMask: number;
	readonly highMask: number;
}

/** The place of these bits in a number of 64 bits whose halves differ in `below` and `above`, without the lowest `left` ones. */
function bitsOf(below: Differing, above: Differing, count: number, left: number): Bits {
	const kept = Math.min(count, Math.max(0, below.bits - left));
	return {
		below: below.shift + left,
		kept,
		above: above.shift + Math.max(0, left - below.bits),
		lowMask: lowest(kept),
		highMask: lowest(count - kept),
	};
}

/** Takes the numbers and keys of the rows at the places from `begin` on into a lane. */
function takeRows(order: Uint32Array, begin: number, from: number, to: number, { low, high }: RadixKeys, bits: Bits, lane: Lane): void {
	const { keys, rows } = lane;
	const { below, kept, above, lowMask, highMask } = bits;
	for (let i = from; i < to; i++) rows[i] = order[begin + i]!;
	if (kept === 0) for (let i = from; i < to; i++) keys[i] = (high![rows[i]!]! >>> above) & highMask;
	else {
		for (let i = from; i < to; i++) keys[i] = (low[rows[i]!]! >>> below) & lowMask;
		if (highMask !== 0) for (let i = from; i < to; i++) keys[i]! |= ((high![rows[i]!]! >>> above) & highMask) << kept;
	}
}

/** Takes other bits of those sorted rows that have the same key as one next to them. Gives how many there are. */
function takeTies(
	{ keys, rows }: Lane,
	from: number,
	to: number,
	size: number,
	{ low, high }: RadixKeys,
	bits: Bits,
	rest: Uint32Array,
): number {
	const { below, kept, above, lowMask, highMask } = bits;
	let count = 0;
	for (let i = from; i < to; i++) {
		const key = keys[i]!;
		if ((i === 0 || keys[i - 1] !== key) && (i === size - 1 || keys[i + 1] !== key)) continue;
		const row = rows[i]!;
		const lower = kept === 0 ? 0 : (low[row]! >>> below) & lowMask;
		rest[i] = highMask === 0 ? lower : lower | (((high![row]! >>> above) & highMask) << kept);
		count++;
	}
	return count;
}

/** Sorts the places `[start, end)` of a lane whose rows had the same key. Gives false if there are too many for that. */
function sortTies({ keys, rows }: Lane, start: number, end: number): boolean {
	const isLarge = end - start > FEW;
	for (let i = start + 1; i < end; i++) {
		const key = keys[i]!;
		if (keys[i - 1]! <= key) continue;
		if (isLarge) return false;
		const row = rows[i]!;
		let place = i;
		for (; place > start && keys[place - 1]! > key; place--) {
			keys[place] = keys[place - 1]!;
			rows[place] = rows[place - 1]!;
		}
		keys[place] = key;
		rows[place] = row;
	}
	return true;
}

/** Goes on with {@link sortTies} from the place `start`. Gives where the last rows with the same key begin, and adds what is left to `large`. */
function sortAllTies(keys: Uint32Array, rest: Lane, start: number, to: number, large: number[]): number {
	for (let i = start + 1; i < to; i++) {
		if (keys[i] === keys[start]) continue;
		if (i - start > 1 && !sortTies(rest, start, i)) large.push(start, i);
		start = i;
	}
	return start;
}

/**
 * Sorts the rows at the places `[begin, end)` of `order` upwards. Rows with equal keys stay in their order. The highest bits that differ are
 * sorted digit by digit; rows that are the same in them are sorted by the others then. With many rows it yields after each million of them,
 * for callers that let others have a turn.
 */
export function* radixSortInSteps(order: Uint32Array, begin: number, end: number, keys: RadixKeys): Generator<void, void> {
	const size = end - begin;
	const { low, high } = keys;
	const first = order[begin]!;
	let bottom = 0;
	let top = 0;
	for (let start = begin; start < end; start += STEP) {
		const stop = Math.min(start + STEP, end);
		bottom |= differingBits(order, start, stop, low, low[first]!);
		if (high) top |= differingBits(order, start, stop, high, high[first]!);
		if (size > STEP) yield;
	}
	const below = differing(bottom);
	const above = differing(top);
	const width = above.bits + below.bits;
	if (width === 0 || isUpwards(order, begin, end, keys)) return;
	const needed = 32 - Math.clz32(size) + SPARE_BITS;
	// What is left has to fit into 32 bits too.
	const bits = Math.min(32, width, Math.max(width - 32, size > SMALL ? Math.ceil(needed / DIGIT) * DIGIT : needed));
	const dropped = width - bits;

	const lanes = lanesFor(size);
	const wanted = bitsOf(below, above, bits, dropped);
	for (let start = 0; start < size; start += STEP) {
		takeRows(order, begin, start, Math.min(start + STEP, size), keys, wanted, lanes[0]);
		if (size > STEP) yield;
	}
	const sorted = yield* sortLane(lanes, size, bits);
	const { rows } = sorted;
	const large: number[] = [];
	if (dropped > 0) {
		const rest: Lane = { keys: (sorted === lanes[0] ? lanes[1] : lanes[0]).keys, rows };
		const others = bitsOf(below, above, dropped, 0);
		let ties = 0;
		for (let start = 0; start < size; start += STEP) {
			ties += takeTies(sorted, start, Math.min(start + STEP, size), size, keys, others, rest.keys);
			if (size > STEP) yield;
		}
		for (let start = 0, from = 0; ties > 0 && from < size; from += STEP) {
			const to = Math.min(from + STEP, size);
			start = sortAllTies(sorted.keys, rest, start, to, large);
			if (to === size && !sortTies(rest, start, size)) large.push(start, size);
			if (size > STEP) yield;
		}
	}
	order.set(rows.length === size ? rows : rows.subarray(0, size), begin);
	let done = 0;
	for (let i = 0; i < large.length; i += 2) {
		const [start, stop] = [large[i]!, large[i + 1]!];
		if (stop - start > STEP) yield* radixSortInSteps(order, begin + start, begin + stop, keys);
		else radixSort(order, begin + start, begin + stop, keys);
		if (stop - done < STEP) continue;
		done = stop;
		yield;
	}
}

/** Sorts like {@link radixSortInSteps}, without a break. */
export function radixSort(order: Uint32Array, begin: number, end: number, keys: RadixKeys): void {
	if (end - begin <= FEW) {
		insertionSort(order, begin, end, keys);
		return;
	}
	const steps = radixSortInSteps(order, begin, end, keys);
	while (!steps.next().done);
}
