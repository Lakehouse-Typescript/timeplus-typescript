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

const DIGIT = 11;
const BUCKETS = 1 << DIGIT;

/** Moves rows by one digit of `keys`, taking `extra` along. Returns false if all rows have the same digit, and moves nothing then. */
function pass(
	from: { order: Uint32Array; keys: Uint32Array; extra: Uint32Array | undefined },
	to: { order: Uint32Array; keys: Uint32Array; extra: Uint32Array | undefined },
	size: number,
	shift: number,
): boolean {
	const { keys, order, extra } = from;
	const places = new Uint32Array(BUCKETS);
	for (let i = 0; i < size; i++) places[(keys[i]! >>> shift) & (BUCKETS - 1)]!++;
	if (places[(keys[0]! >>> shift) & (BUCKETS - 1)] === size) return false;
	for (let digit = 0, sum = 0; digit < BUCKETS; digit++) {
		const count = places[digit]!;
		places[digit] = sum;
		sum += count;
	}
	const { keys: newKeys, order: newOrder, extra: newExtra } = to;
	if (extra && newExtra) {
		for (let i = 0; i < size; i++) {
			const key = keys[i]!;
			const place = places[(key >>> shift) & (BUCKETS - 1)]!++;
			newKeys[place] = key;
			newExtra[place] = extra[i]!;
			newOrder[place] = order[i]!;
		}
	} else {
		for (let i = 0; i < size; i++) {
			const key = keys[i]!;
			const place = places[(key >>> shift) & (BUCKETS - 1)]!++;
			newKeys[place] = key;
			newOrder[place] = order[i]!;
		}
	}
	return true;
}

/** Sorts the rows at the places `[begin, end)` of `order` upwards. Rows with equal keys stay in their order. */
export function radixSort(order: Uint32Array, begin: number, end: number, { low, high }: RadixKeys): void {
	const size = end - begin;
	if (size < 2) return;
	const rows = order.subarray(begin, end);
	const take = (source: Uint32Array): Uint32Array<ArrayBuffer> => {
		const keys = new Uint32Array(size);
		for (let i = 0; i < size; i++) keys[i] = source[rows[i]!]!;
		return keys;
	};
	let from = { order: rows.slice(), keys: take(low), extra: high && take(high) };
	let to = { order: new Uint32Array(size), keys: new Uint32Array(size), extra: high && new Uint32Array(size) };
	for (const half of high ? [0, 1] : [0]) {
		if (half === 1) {
			// the lower halves are done and not needed any more
			from = { order: from.order, keys: from.extra!, extra: undefined };
			to = { order: to.order, keys: to.extra!, extra: undefined };
		}
		for (let shift = 0; shift < 32; shift += DIGIT) if (pass(from, to, size, shift)) [from, to] = [to, from];
	}
	rows.set(from.order);
}
