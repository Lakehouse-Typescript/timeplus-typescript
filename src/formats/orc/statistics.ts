import { bytesToString } from "../../common/bstr.ts";
import type { ColumnStatistics } from "./messages.ts";

/**
 * What ORC files say about the values of a column: for each 10000 rows, for each stripe and for the whole file. The first are worked out from
 * the values, the others put together from them.
 */
export class Statistics {
	count = 0;
	hasNull = false;

	reset(): void {
		this.count = 0;
		this.hasNull = false;
	}

	merge(other: this): void {
		this.count += other.count;
		this.hasNull ||= other.hasNull;
	}

	/** What only a kind of columns has. */
	protected details(): ColumnStatistics {
		return {};
	}

	message(): ColumnStatistics {
		return { numberOfValues: this.count, hasNull: this.hasNull ? 1 : 0, ...this.details() };
	}
}

/** Lists and maps; nobody counts the entries of those that cannot be null. */
export class ListStatistics extends Statistics {
	protected override details(): ColumnStatistics {
		return { collections: { totalChildren: 0 } };
	}
}

export class BooleanStatistics extends Statistics {
	trueCount = 0;

	override reset(): void {
		super.reset();
		this.trueCount = 0;
	}

	override merge(other: this): void {
		super.merge(other);
		this.trueCount += other.trueCount;
	}

	protected override details(): ColumnStatistics {
		return { booleans: { count: [this.trueCount] } };
	}

	add(values: Uint8Array, start: number, end: number, nulls: Uint8Array | undefined): void {
		let count = 0;
		for (let i = start; i < end; i++) if (values[i] !== 0 && nulls?.[i] !== 1) count++;
		this.trueCount += count;
	}
}

export class BinaryStatistics extends Statistics {
	totalLength = 0;

	override reset(): void {
		super.reset();
		this.totalLength = 0;
	}

	override merge(other: this): void {
		super.merge(other);
		this.totalLength += other.totalLength;
	}

	protected override details(): ColumnStatistics {
		return { binaries: { totalLength: this.totalLength } };
	}
}

/** Compares bytes like `strncmp`, which stops at zeros, and then by length. */
function compareTexts(left: Uint8Array, right: Uint8Array, start: number, end: number): number {
	const size = end - start;
	const common = Math.min(left.length, size);
	for (let i = 0; i < common; i++) {
		const byte = left[i]!;
		const other = right[start + i]!;
		if (byte !== other) return byte - other;
		if (byte === 0) break;
	}
	return left.length - size;
}

function isLess(left: Uint8Array, right: Uint8Array): boolean {
	const common = Math.min(left.length, right.length);
	for (let i = 0; i < common; i++) if (left[i] !== right[i]) return left[i]! < right[i]!;
	return left.length < right.length;
}

export class TextStatistics extends BinaryStatistics {
	#least: Uint8Array | undefined;
	#most: Uint8Array | undefined;

	override reset(): void {
		super.reset();
		this.#least = undefined;
		this.#most = undefined;
	}

	override merge(other: this): void {
		super.merge(other);
		if (!other.#least) return;
		if (!this.#least || isLess(other.#least, this.#least)) this.#least = other.#least;
		if (!this.#most || isLess(this.#most, other.#most!)) this.#most = other.#most;
	}

	protected override details(): ColumnStatistics {
		const { totalLength } = this;
		if (!this.#least) return { strings: { totalLength } };
		return { strings: { minimum: bytesToString(this.#least), maximum: bytesToString(this.#most!), totalLength } };
	}

	add(chars: Uint8Array, offsets: Uint32Array, start: number, end: number, nulls: Uint8Array | undefined): void {
		let least = this.#least;
		let most = this.#most;
		for (let i = start; i < end; i++) {
			if (nulls?.[i] === 1) continue;
			const from = offsets[i]!;
			const to = offsets[i + 1]!;
			if (!least || !most) least = most = chars.subarray(from, to);
			else {
				if (compareTexts(least, chars, from, to) > 0) least = chars.subarray(from, to);
				if (compareTexts(most, chars, from, to) < 0) most = chars.subarray(from, to);
			}
		}
		// The bytes of the block are not kept.
		if (least !== this.#least) this.#least = least!.slice();
		if (most !== this.#most) this.#most = most!.slice();
	}
}

export class DoubleStatistics extends Statistics {
	#least: number | undefined;
	#most = 0;
	#sum = 0;

	override reset(): void {
		super.reset();
		this.#least = undefined;
		this.#sum = 0;
	}

	override merge(other: this): void {
		super.merge(other);
		if (other.#least !== undefined) {
			if (this.#least === undefined || other.#least < this.#least) {
				if (this.#least === undefined) this.#most = other.#most;
				this.#least = other.#least;
			}
			if (this.#most < other.#most) this.#most = other.#most;
		}
		this.#sum += other.#sum;
	}

	protected override details(): ColumnStatistics {
		if (this.#least === undefined) return { doubles: { sum: this.#sum } };
		return { doubles: { minimum: this.#least, maximum: this.#most, sum: this.#sum } };
	}

	add(values: Float32Array | Float64Array, start: number, end: number, nulls: Uint8Array | undefined): void {
		let least = this.#least;
		let most = this.#most;
		let sum = this.#sum;
		for (let i = start; i < end; i++) {
			if (nulls?.[i] === 1) continue;
			const value = values[i]!;
			if (least === undefined) least = most = value;
			else if (value < least) least = value;
			else if (most < value) most = value;
			sum += value;
		}
		this.#least = least;
		this.#most = most;
		this.#sum = sum;
	}
}

/** Times in milliseconds with the nanoseconds that are left. */
export class TimeStatistics extends Statistics {
	#least: number | undefined;
	#most = 0;
	#leastNanos = 0;
	#mostNanos = 999_999;

	override reset(): void {
		super.reset();
		this.#least = undefined;
		this.#leastNanos = 0;
		this.#mostNanos = 999_999;
	}

	override merge(other: this): void {
		super.merge(other);
		if (other.#least === undefined) return;
		this.addTime(other.#least, other.#leastNanos);
		this.addTime(other.#most, other.#mostNanos);
	}

	protected override details(): ColumnStatistics {
		if (this.#least === undefined) return { timestamps: {} };
		return {
			timestamps: {
				minimumUtc: this.#least,
				maximumUtc: this.#most,
				...(this.#leastNanos !== 0 && { minimumNanos: this.#leastNanos + 1 }),
				...(this.#mostNanos !== 999_999 && { maximumNanos: this.#mostNanos + 1 }),
			},
		};
	}

	addTime(milliseconds: number, nanos: number): void {
		if (this.#least === undefined) {
			this.#least = this.#most = milliseconds;
			this.#leastNanos = this.#mostNanos = nanos;
			return;
		}
		if (milliseconds < this.#least || (milliseconds === this.#least && nanos < this.#leastNanos)) {
			this.#least = milliseconds;
			this.#leastNanos = nanos;
		}
		if (milliseconds > this.#most || (milliseconds === this.#most && nanos > this.#mostNanos)) {
			this.#most = milliseconds;
			this.#mostNanos = nanos;
		}
	}
}

/** Whether the first number of several words is less than the second; the last word has the sign. */
function isLessAt(words: Int32Array, left: number, right: number, width: number): boolean {
	let k = width - 1;
	if (words[left + k] !== words[right + k]) return words[left + k]! < words[right + k]!;
	for (k--; k >= 0; k--) if (words[left + k] !== words[right + k]) return words[left + k]! >>> 0 < words[right + k]! >>> 0;
	return false;
}

function numberAt(words: Int32Array, at: number, width: number): bigint {
	let value = BigInt(words[at + width - 1]!);
	for (let k = width - 2; k >= 0; k--) value = (value << 32n) | BigInt(words[at + k]! >>> 0);
	return value;
}

/** Whole numbers of any width. */
abstract class NumberStatistics extends Statistics {
	protected least: bigint | undefined;
	protected most = 0n;
	/** Undefined if it left the range that it may have. */
	protected sum: bigint | undefined = 0n;
	/** The largest number that a sum may be. */
	protected abstract readonly limit: bigint;

	override reset(): void {
		super.reset();
		this.least = undefined;
		this.sum = 0n;
	}

	override merge(other: this): void {
		super.merge(other);
		if (other.least !== undefined) this.#widen(other.least, other.most);
		this.sum = this.sum === undefined || other.sum === undefined ? undefined : this.#checked(this.sum + other.sum);
	}

	#widen(least: bigint, most: bigint): void {
		if (this.least === undefined || least < this.least) {
			if (this.least === undefined) this.most = most;
			this.least = least;
		}
		if (most > this.most) this.most = most;
	}

	#checked(sum: bigint): bigint | undefined {
		return sum > this.limit || sum < -this.limit - 1n ? undefined : sum;
	}

	/** Adds numbers of one word. */
	addWords(words: Int32Array, start: number, end: number, nulls: Uint8Array | undefined, hasSign = true): void {
		let least = Number.POSITIVE_INFINITY;
		let most = Number.NEGATIVE_INFINITY;
		let sum = 0;
		for (let i = start; i < end; i++) {
			if (nulls?.[i] === 1) continue;
			const value = hasSign ? words[i]! : words[i]! >>> 0;
			if (value < least) least = value;
			if (value > most) most = value;
			sum += value;
		}
		if (least > most) return;
		this.#widen(BigInt(least), BigInt(most));
		if (this.sum !== undefined) this.sum = this.#checked(this.sum + BigInt(sum));
	}

	/** Adds numbers of `width` words, the lowest one first. */
	addWide(words: Int32Array, start: number, end: number, nulls: Uint8Array | undefined, width: 2 | 4): void {
		let least = -1;
		let most = -1;
		let count = 0;
		// Sums of so few words are exact.
		const sums = [0, 0, 0, 0];
		for (let i = start; i < end; i++) {
			if (nulls?.[i] === 1) continue;
			const at = i * width;
			if (count++ === 0) least = most = at;
			else if (isLessAt(words, at, least, width)) least = at;
			else if (isLessAt(words, most, at, width)) most = at;
			for (let k = 0; k < width - 1; k++) sums[k]! += words[at + k]! >>> 0;
			sums[width - 1]! += words[at + width - 1]!;
		}
		if (count === 0) return;
		const smallest = numberAt(words, least, width);
		const largest = numberAt(words, most, width);
		this.#widen(smallest, largest);
		if (this.sum === undefined) return;
		const farthest = -smallest > largest ? -smallest : largest;
		const before = this.sum < 0n ? -this.sum : this.sum;
		if (farthest * BigInt(count) + before <= this.limit) {
			let sum = 0n;
			for (let k = width - 1; k >= 0; k--) sum = (sum << 32n) + BigInt(sums[k]!);
			this.sum += sum;
			return;
		}
		// The sum counts as lost if it leaves the range at any row.
		for (let i = start; i < end && this.sum !== undefined; i++) {
			if (nulls?.[i] !== 1) this.sum = this.#checked(this.sum + numberAt(words, i * width, width));
		}
	}
}

export class IntegerStatistics extends NumberStatistics {
	protected readonly limit = (1n << 63n) - 1n;

	protected override details(): ColumnStatistics {
		const { least, most, sum } = this;
		return { integers: { ...(least !== undefined && { minimum: least, maximum: most }), ...(sum !== undefined && { sum }) } };
	}
}

export class DateStatistics extends IntegerStatistics {
	protected override details(): ColumnStatistics {
		const { least, most } = this;
		return { dates: least === undefined ? {} : { minimum: least, maximum: most } };
	}
}

export class DecimalStatistics extends NumberStatistics {
	protected readonly limit = (1n << 127n) - 1n;
	readonly #scale: number;

	constructor(scale: number) {
		super();
		this.#scale = scale;
	}

	protected override details(): ColumnStatistics {
		const { least, most, sum } = this;
		const text = (value: bigint) => decimalText(value, this.#scale);
		return {
			decimals: { ...(least !== undefined && { minimum: text(least), maximum: text(most) }), ...(sum !== undefined && { sum: text(sum) }) },
		};
	}
}

/** A decimal without zeros at the end of its fraction. */
function decimalText(value: bigint, scale: number): string {
	if (scale === 0) return `${value}`;
	const digits = `${value < 0n ? -value : value}`.padStart(scale + 1, "0");
	const point = digits.length - scale;
	return `${value < 0n ? "-" : ""}${digits.slice(0, point)}.${digits.slice(point)}`.replace(/\.?0*$/, "");
}
