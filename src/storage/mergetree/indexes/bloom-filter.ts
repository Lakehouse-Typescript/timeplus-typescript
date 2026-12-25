import {
	type Column,
	ColumnArray,
	ColumnFixedString,
	ColumnLowCardinality,
	ColumnNullable,
	ColumnString,
	ColumnVector,
	ColumnWide,
} from "../../../columns/index.ts";
import { DbError } from "../../../common/errors.ts";
import { cityHash64Into, hash128to64, high, intHash64Words } from "../../../common/hash/index.ts";
import { add, sub } from "../../../common/hash/words.ts";
import { type DataType, isArray, isLowCardinality, isNullable } from "../../../types/index.ts";

/** The words of 0x9ae16a3b2f90404f, which CityHash64 takes away when it has a seed. */
const K2_LOW = 0x2f90404f;
const K2_HIGH = 0x9ae16a3b | 0;

const scratch = new Int32Array(2);

/** Finds the remainder of unsigned 64-bit numbers. */
class Divisor {
	readonly #divisor: number;
	readonly #inverse: number;
	/** What is left of 2³². */
	readonly #word: number;

	constructor(divisor: number) {
		this.#divisor = divisor;
		this.#inverse = 1 / divisor;
		this.#word = 2 ** 32 % divisor;
	}

	/** For whole numbers below 2⁵³. This is much faster than `%`. */
	#small(value: number): number {
		const rest = value - Math.floor(value * this.#inverse) * this.#divisor;
		return rest < 0 ? rest + this.#divisor : rest >= this.#divisor ? rest - this.#divisor : rest;
	}

	remainder(low: number, top: number): number {
		if (this.#divisor <= 2 ** 26) return this.#small(this.#small(top >>> 0) * this.#word + (low >>> 0));
		return Number(((BigInt(top >>> 0) << 32n) | BigInt(low >>> 0)) % BigInt(this.#divisor));
	}
}

/** The seeds that make several hashes out of the one hash of a value. */
const seeds = Int32Array.from(
	new BigUint64Array([
		13635471485423070496n,
		10336109063487487899n,
		17779957404565211594n,
		8988612159822229247n,
		4954614162757618085n,
		12980113590177089081n,
		9263883436177860930n,
		3656772712723269762n,
		10362091744962961274n,
		7582936617938287249n,
		15033938188484401405n,
		18286745649494826751n,
		6852245486148412312n,
		8886056245089344681n,
		10151472371158292780n,
	]).reduce<number[]>((words, seed) => {
		words.push(Number(BigInt.asIntN(32, seed)), Number(BigInt.asIntN(32, seed >> 32n)));
		return words;
	}, []),
);

/** A set of bits that says of a value that it was surely not added, or that it may have been. */
export class BloomFilter {
	readonly bytes: Uint8Array;
	readonly #bits: Divisor;

	constructor(bytes: Uint8Array) {
		this.bytes = bytes;
		// Whole 64-bit words are kept in memory, but only the bits of the given bytes are used.
		this.#bits = new Divisor(bytes.length * 8);
	}

	/** Adds a value by its hash. */
	addHash(low: number, top: number, functions: number): void {
		for (let i = 0; i < functions; i++) {
			const word = hash128to64(low, top, seeds[2 * i]!, seeds[2 * i + 1]!);
			const bit = this.#bits.remainder(word, high);
			this.bytes[bit >>> 3]! |= 1 << (bit & 7);
		}
	}

	hasHash(low: number, top: number, functions: number): boolean {
		for (let i = 0; i < functions; i++) {
			const word = hash128to64(low, top, seeds[2 * i]!, seeds[2 * i + 1]!);
			const bit = this.#bits.remainder(word, high);
			if ((this.bytes[bit >>> 3]! & (1 << (bit & 7))) === 0) return false;
		}
		return true;
	}

	/** Adds the bytes of a word of a text. */
	addText(bytes: Uint8Array, start: number, end: number, functions: number, seed: TextSeed): void {
		cityHash64Into(bytes, start, end, scratch, 0);
		const low = sub(scratch[0]!, scratch[1]!, K2_LOW, K2_HIGH);
		const top = high;
		let atLow = hash128to64(low, top, seed.firstLow, seed.firstHigh);
		let atHigh = high;
		const stepLow = hash128to64(low, top, seed.secondLow, seed.secondHigh);
		const stepHigh = high;
		for (let i = 0; i < functions; i++) {
			const bit = this.#bits.remainder(atLow, atHigh);
			this.bytes[bit >>> 3]! |= 1 << (bit & 7);
			// The next one is `first + i * second + i * i`.
			atLow = add(atLow, atHigh, stepLow, stepHigh);
			atLow = add(atLow, high, 2 * i + 1, 0);
			atHigh = high;
		}
	}

	/** True if all that is in `other` may be in this one. */
	contains(other: BloomFilter): boolean {
		const mine = this.bytes;
		const theirs = other.bytes;
		for (let i = 0; i < mine.length; i++) if ((mine[i]! & theirs[i]!) !== theirs[i]) return false;
		return true;
	}
}

/** Seeds of the two hashes of a word. */
export interface TextSeed {
	readonly firstLow: number;
	readonly firstHigh: number;
	readonly secondLow: number;
	readonly secondHigh: number;
}

export function textSeed(seed: bigint): TextSeed {
	const second = BigInt.asUintN(64, 845897321n * seed + 217728422n);
	const word = (value: bigint): number => Number(BigInt.asIntN(32, value));
	return { firstLow: word(seed), firstHigh: word(seed >> 32n), secondLow: word(second), secondHigh: word(second >> 32n) };
}

/** A set of 64-bit hashes. */
export class HashSet {
	size = 0;
	#words = new Int32Array(32);
	#used = new Uint8Array(16);

	add(low: number, top: number): void {
		if (this.size * 2 >= this.#used.length) this.#grow();
		if (this.#insert(low, top)) this.size++;
	}

	#insert(low: number, top: number): boolean {
		const mask = this.#used.length - 1;
		const words = this.#words;
		for (let slot = (low ^ (low >>> 15)) & mask; ; slot = (slot + 1) & mask) {
			if (this.#used[slot] === 0) {
				this.#used[slot] = 1;
				words[2 * slot] = low;
				words[2 * slot + 1] = top;
				return true;
			}
			if (words[2 * slot] === low && words[2 * slot + 1] === top) return false;
		}
	}

	#grow(): void {
		const old = this.#words;
		const used = this.#used;
		this.#words = new Int32Array(old.length * 2);
		this.#used = new Uint8Array(used.length * 2);
		for (let slot = 0; slot < used.length; slot++) if (used[slot] !== 0) this.#insert(old[2 * slot]!, old[2 * slot + 1]!);
	}

	forEach(visit: (low: number, top: number) => void): void {
		for (let slot = 0; slot < this.#used.length; slot++) {
			if (this.#used[slot] !== 0) visit(this.#words[2 * slot]!, this.#words[2 * slot + 1]!);
		}
	}
}

/** The type of the values that go into the filter: without arrays, nulls and dictionaries around them. */
export function valueType(type: DataType): DataType {
	if (isArray(type)) {
		if (isArray(type.nested)) throw unexpectedType(type);
		return valueType(type.nested);
	}
	return isNullable(type) || isLowCardinality(type) ? valueType(type.nested) : type;
}

export const unexpectedType = (type: DataType): DbError =>
	new DbError("BAD_ARGUMENTS", `Unexpected type ${type.name} of bloom filter index.`);

const hashable = new Set<DataType["id"]>([
	...(["uint8", "uint16", "uint32", "uint64", "uint128", "uint256", "int8", "int16", "int32", "int64", "int128", "int256"] as const),
	...(["bool", "enum8", "enum16", "date", "date32", "datetime", "float32", "float64", "uuid", "string", "fixed_string"] as const),
]);

const emptyArrays = new Int32Array(2);
const floatScratch = new Float64Array(1);
const floatWords = new Int32Array(floatScratch.buffer);

/** Hashes of the values in some rows of a column, as pairs of words. For arrays those of all their elements. */
export function hashValues(type: DataType, column: Column, start: number, end: number): Int32Array {
	let values = column.full();
	if (values instanceof ColumnArray) {
		const { offsets, data } = values;
		if (data instanceof ColumnNullable) throw unexpectedType(type);
		start = offsets[start]!;
		end = offsets[end]!;
		if (start === end) return emptyArrays;
		values = data;
	}
	const actual = valueType(type);
	if (!hashable.has(actual.id)) throw unexpectedType(actual);
	if (values instanceof ColumnNullable) values = values.nested;
	if (values instanceof ColumnLowCardinality) {
		const { dictionary, indexes } = values;
		const plain = dictionary instanceof ColumnNullable ? dictionary.nested : dictionary;
		const hashes = hashPlain(plain, 0, plain.size);
		const out = new Int32Array(2 * (end - start));
		for (let row = start; row < end; row++) {
			out[2 * (row - start)] = hashes[2 * indexes[row]!]!;
			out[2 * (row - start) + 1] = hashes[2 * indexes[row]! + 1]!;
		}
		return out;
	}
	return hashPlain(values, start, end);
}

function hashPlain(column: Column, start: number, end: number): Int32Array {
	const out = new Int32Array(2 * (end - start));
	if (column instanceof ColumnString) {
		const { chars, offsets } = column;
		for (let row = start; row < end; row++) cityHash64Into(chars, offsets[row]!, offsets[row + 1]!, out, 2 * (row - start));
		return out;
	}
	if (column instanceof ColumnFixedString) {
		const { chars, width } = column;
		for (let row = start; row < end; row++) cityHash64Into(chars, row * width, (row + 1) * width, out, 2 * (row - start));
		return out;
	}
	if (column instanceof ColumnWide) {
		const words = new Int32Array(column.data.buffer, column.data.byteOffset, column.data.length * 2);
		const width = column.words * 2;
		for (let row = start; row < end; row++) {
			let low = 0;
			let top = 0;
			// Proton leaves the highest word of 256-bit numbers out.
			for (let i = 0; i < Math.min(width, 6); i += 2) {
				low ^= words[row * width + i]!;
				top ^= words[row * width + i + 1]!;
			}
			out[2 * (row - start)] = intHash64Words(low, top);
			out[2 * (row - start) + 1] = high;
		}
		return out;
	}
	if (!(column instanceof ColumnVector)) {
		throw new DbError("ILLEGAL_COLUMN", "Illegal column type was passed to the bloom filter index.");
	}
	const { kind, data } = column;
	if (kind === "u64" || kind === "i64") {
		const { words } = column;
		for (let i = 0; i < out.length; i += 2) {
			out[i] = intHash64Words(words[2 * start + i]!, words[2 * start + i + 1]!);
			out[i + 1] = high;
		}
		return out;
	}
	const numbers = data as Exclude<typeof data, BigInt64Array | BigUint64Array>;
	const isFloat = kind === "f32" || kind === "f64";
	const mask = kind === "i8" ? 0xff : kind === "i16" ? 0xffff : -1;
	for (let row = start; row < end; row++) {
		const at = 2 * (row - start);
		if (isFloat) {
			floatScratch[0] = numbers[row]!;
			out[at] = intHash64Words(floatWords[0]!, floatWords[1]!);
		} else out[at] = intHash64Words(numbers[row]! & mask, 0);
		out[at + 1] = high;
	}
	return out;
}

/** Chances that a value is found by mistake: by bits for each row, and by the number of hash functions. */
const mistakes: readonly (readonly number[])[] = [
	[1.0],
	[1.0, 1.0],
	[1.0, 0.393, 0.4],
	[1.0, 0.283, 0.237, 0.253],
	[1.0, 0.221, 0.155, 0.147, 0.16],
	[1.0, 0.181, 0.109, 0.092, 0.092, 0.101],
	[1.0, 0.154, 0.0804, 0.0609, 0.0561, 0.0578, 0.0638],
	[1.0, 0.133, 0.0618, 0.0423, 0.0359, 0.0347, 0.0364],
	[1.0, 0.118, 0.0489, 0.0306, 0.024, 0.0217, 0.0216, 0.0229],
	[1.0, 0.105, 0.0397, 0.0228, 0.0166, 0.0141, 0.0133, 0.0135, 0.0145],
	[1.0, 0.0952, 0.0329, 0.0174, 0.0118, 0.00943, 0.00844, 0.00819, 0.00846],
	[1.0, 0.0869, 0.0276, 0.0136, 0.00864, 0.0065, 0.00552, 0.00513, 0.00509],
	[1.0, 0.08, 0.0236, 0.0108, 0.00646, 0.00459, 0.00371, 0.00329, 0.00314],
	[1.0, 0.074, 0.0203, 0.00875, 0.00492, 0.00332, 0.00255, 0.00217, 0.00199, 0.00194],
	[1.0, 0.0689, 0.0177, 0.00718, 0.00381, 0.00244, 0.00179, 0.00146, 0.00129, 0.00121, 0.0012],
	[1.0, 0.0645, 0.0156, 0.00596, 0.003, 0.00183, 0.00128, 0.001, 0.000852, 0.000775, 0.000744],
	[1.0, 0.0606, 0.0138, 0.005, 0.00239, 0.00139, 0.000935, 0.000702, 0.000574, 0.000505, 0.00047, 0.000459],
	[1.0, 0.0571, 0.0123, 0.00423, 0.00193, 0.00107, 0.000692, 0.000499, 0.000394, 0.000335, 0.000302, 0.000287, 0.000284],
	[1.0, 0.054, 0.0111, 0.00362, 0.00158, 0.000839, 0.000519, 0.00036, 0.000275, 0.000226, 0.000198, 0.000183, 0.000176],
	[1.0, 0.0513, 0.00998, 0.00312, 0.0013, 0.000663, 0.000394, 0.000264, 0.000194, 0.000155, 0.000132, 0.000118, 0.000111, 0.000109],
];
/** The number of hash functions with the least chance of a mistake, by bits for each row. */
const best = [0, 0, 1, 2, 3, 3, 4, 5, 6, 6, 7, 8, 8, 9, 10, 10, 11, 12, 12, 13] as const;

/** The smallest filter that is wrong about at most this share of values. */
export function chooseFilter(maxMistakes: number): { bitsPerRow: number; functions: number } {
	for (let bitsPerRow = 1; bitsPerRow < best.length; bitsPerRow++) {
		const chances = mistakes[bitsPerRow]!;
		if (chances[best[bitsPerRow]!]! > maxMistakes) continue;
		for (let functions = best[bitsPerRow]!; functions > 0; functions--) {
			if (chances[functions]! > maxMistakes) return { bitsPerRow, functions: functions + 1 };
		}
	}
	return { bitsPerRow: 19, functions: best[19] };
}
