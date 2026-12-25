import type { PlainValues } from "./encode.ts";
import type { Statistics as Written } from "./metadata.ts";

/** The least and the greatest value of a page or of a column. */
export interface Statistics {
	add(from: number, to: number): void;
	merge(other: this): void;
	clear(): void;
	get(): Written;
}

/** Longer texts do not stand in the statistics. */
const mostBytes = 4096;

export type NumberKind = "bool" | "i32" | "u32" | "i64" | "u64" | "f32" | "f64";

const views = {
	bool: Uint8Array,
	i32: Int32Array,
	u32: Uint32Array,
	f32: Float32Array,
	f64: Float64Array,
} as const;

type Numbers = Uint8Array | Int32Array | Uint32Array | Float32Array | Float64Array;

/** What the least and the greatest value start with. For floating point numbers the latter is the least positive one. */
const limits: Readonly<Record<keyof typeof views, readonly [least: number, greatest: number]>> = {
	bool: [1, 0],
	i32: [2 ** 31 - 1, -(2 ** 31)],
	u32: [2 ** 32 - 1, 0],
	f32: [3.4028234663852886e38, 1.1754943508222875e-38],
	f64: [Number.MAX_VALUE, 2.2250738585072014e-308],
};

class NumberStatistics implements Statistics {
	readonly #kind: keyof typeof views;
	readonly #values: Numbers;
	#min: number;
	#max: number;

	constructor(kind: keyof typeof views, values: Numbers) {
		this.#kind = kind;
		this.#values = values;
		[this.#min, this.#max] = limits[kind];
	}

	add(from: number, to: number): void {
		const values = this.#values;
		let min = this.#min;
		let max = this.#max;
		for (let i = from; i < to; i++) {
			const value = values[i]!;
			if (value < min) min = value;
			if (value > max) max = value;
		}
		this.#min = min;
		this.#max = max;
	}

	merge(other: NumberStatistics): void {
		if (other.#min < this.#min) this.#min = other.#min;
		if (other.#max > this.#max) this.#max = other.#max;
	}

	clear(): void {
		[this.#min, this.#max] = limits[this.#kind];
	}

	#write(value: number): Uint8Array {
		return new Uint8Array(new views[this.#kind]([value]).buffer);
	}

	get(): Written {
		return bothWays(this.#write(this.#min), this.#write(this.#max), this.#kind !== "bool" && this.#kind !== "u32");
	}
}

/** Numbers with a sign stand in the fields of older versions too. */
const bothWays = (minValue: Uint8Array, maxValue: Uint8Array, isSigned: boolean): Written =>
	isSigned ? { min: minValue, max: maxValue, minValue, maxValue } : { minValue, maxValue };

/** Whole numbers of 64 bits, as pairs of words. */
class WideStatistics implements Statistics {
	readonly #words: Int32Array;
	/** Flips the highest bit of numbers without a sign, so that they compare like those with one. */
	readonly #flip: number;
	#minLow = 0;
	#minHigh = 0;
	#maxLow = 0;
	#maxHigh = 0;

	constructor(words: Int32Array, isSigned: boolean) {
		this.#words = words;
		this.#flip = isSigned ? 0 : -(2 ** 31);
		this.clear();
	}

	add(from: number, to: number): void {
		const words = this.#words;
		const flip = this.#flip;
		for (let i = from; i < to; i++) this.#take(words[2 * i]! >>> 0, words[2 * i + 1]! ^ flip);
	}

	#take(low: number, high: number): void {
		if (high < this.#minHigh || (high === this.#minHigh && low < this.#minLow)) {
			this.#minHigh = high;
			this.#minLow = low;
		}
		if (high > this.#maxHigh || (high === this.#maxHigh && low > this.#maxLow)) {
			this.#maxHigh = high;
			this.#maxLow = low;
		}
	}

	merge(other: WideStatistics): void {
		this.#take(other.#minLow, other.#minHigh);
		this.#take(other.#maxLow, other.#maxHigh);
	}

	clear(): void {
		this.#minLow = 2 ** 32 - 1;
		this.#minHigh = 2 ** 31 - 1;
		this.#maxLow = 0;
		this.#maxHigh = -(2 ** 31);
	}

	get(): Written {
		const write = (low: number, high: number): Uint8Array => new Uint8Array(new Int32Array([low, high ^ this.#flip]).buffer);
		return bothWays(write(this.#minLow, this.#minHigh), write(this.#maxLow, this.#maxHigh), this.#flip === 0);
	}
}

/** Compares as `memcmp`, and then the lengths. */
function compare(a: Uint8Array, aStart: number, aEnd: number, b: Uint8Array, bStart: number, bEnd: number): number {
	const length = Math.min(aEnd - aStart, bEnd - bStart);
	for (let i = 0; i < length; i++) {
		const difference = a[aStart + i]! - b[bStart + i]!;
		if (difference !== 0) return difference;
	}
	return aEnd - aStart - (bEnd - bStart);
}

class ByteStatistics implements Statistics {
	readonly #values: Extract<PlainValues, { kind: "texts" | "fixed" }>;
	/** Rows of the values; -1 if there are none. */
	#min = -1;
	#max = -1;

	constructor(values: Extract<PlainValues, { kind: "texts" | "fixed" }>) {
		this.#values = values;
	}

	#compare(a: number, b: number): number {
		const { chars } = this.#values;
		return compare(chars, this.#start(a), this.#start(a + 1), chars, this.#start(b), this.#start(b + 1));
	}

	#start(row: number): number {
		const values = this.#values;
		return values.kind === "texts" ? values.offsets[row]! : row * values.width;
	}

	add(from: number, to: number): void {
		for (let i = from; i < to; i++) {
			if (this.#min < 0) this.#min = this.#max = i;
			else if (this.#compare(i, this.#min) < 0) this.#min = i;
			else if (this.#compare(i, this.#max) > 0) this.#max = i;
		}
	}

	merge(other: ByteStatistics): void {
		if (other.#min < 0) return;
		if (this.#min < 0 || this.#compare(other.#min, this.#min) < 0) this.#min = other.#min;
		if (this.#max < 0 || this.#compare(other.#max, this.#max) > 0) this.#max = other.#max;
	}

	clear(): void {
		this.#min = -1;
		this.#max = -1;
	}

	get(): Written {
		if (this.#min < 0) return {};
		const { chars } = this.#values;
		const bytesOf = (row: number): Uint8Array | undefined => {
			const start = this.#start(row);
			const end = this.#start(row + 1);
			return end - start <= mostBytes ? chars.slice(start, end) : undefined;
		};
		const minValue = bytesOf(this.#min);
		const maxValue = bytesOf(this.#max);
		return { ...(minValue && { minValue }), ...(maxValue && { maxValue }) };
	}
}

/** Statistics of values; numbers are compared as `kind` says. */
export function newStatistics(values: PlainValues, kind: NumberKind | undefined): Statistics {
	switch (values.kind) {
		case "bits":
			return new NumberStatistics("bool", values.bytes);
		case "words": {
			const { words, wide } = values;
			if (kind === "i64" || kind === "u64") return new WideStatistics(words, kind === "i64");
			return new NumberStatistics(kind!, new views[kind!](words.buffer, words.byteOffset, wide ? words.length / 2 : words.length));
		}
		default:
			return new ByteStatistics(values);
	}
}
