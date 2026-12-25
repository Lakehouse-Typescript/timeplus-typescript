import { DbError } from "../common/errors.ts";
import { ByteReader, type ByteWriter } from "../common/bytes.ts";
import { type Combination, difference, intersection, RoaringBitmap, symmetricDifference, union } from "../common/roaring.ts";
import { NumberList } from "./value-list.ts";

/** Up to so many numbers are kept in the order they came in. */
const SMALL_SIZE = 32;

/** An integer type whose numbers are kept in sets. */
export interface SetNumbers {
	readonly bytes: number;
	readonly signed: boolean;
}

/** Halves of an integer with 64 bits, both without a sign. Smaller integers keep their sign as if they had 32 bits, with an upper half of 0. */
export interface Halves {
	readonly high: number;
	readonly low: number;
}

/** The state of `group_bitmap`: a short list at first, and compressed bits when there are more than 32 numbers. */
export class BitmapSet {
	readonly numbers: SetNumbers;
	/** Functions that combine many sets note here that they have taken the first one. */
	isStarted = false;
	readonly #highs: number[] = [];
	readonly #lows: number[] = [];
	#large: RoaringBitmap | undefined;

	constructor(numbers: SetNumbers) {
		this.numbers = numbers;
	}

	get size(): number {
		return this.#large?.size ?? this.#lows.length;
	}

	get isLarge(): boolean {
		return this.#large !== undefined;
	}

	#findSmall(high: number, low: number): number {
		const lows = this.#lows;
		for (let i = 0; i < lows.length; i++) if (lows[i] === low && this.#highs[i] === high) return i;
		return -1;
	}

	add(high: number, low: number): void {
		if (this.#large) {
			this.#large.add(high, low);
			return;
		}
		if (this.#findSmall(high, low) >= 0) return;
		if (this.#lows.length === SMALL_SIZE) {
			this.#toLarge().add(high, low);
			return;
		}
		this.#highs.push(high);
		this.#lows.push(low);
	}

	#has(high: number, low: number): boolean {
		return this.#large ? this.#large.has(high, low) : this.#findSmall(high, low) >= 0;
	}

	/** Goes through the numbers as long as `visit` gives true. */
	visit(visit: (high: number, low: number) => boolean): void {
		if (this.#large) {
			this.#large.visit(visit);
			return;
		}
		for (let i = 0; i < this.#lows.length; i++) if (!visit(this.#highs[i]!, this.#lows[i]!)) return;
	}

	#copyLarge(): RoaringBitmap {
		if (this.#large) return this.#large;
		const large = new RoaringBitmap(this.numbers.bytes === 8);
		for (let i = 0; i < this.#lows.length; i++) large.add(this.#highs[i]!, this.#lows[i]!);
		return large;
	}

	#toLarge(): RoaringBitmap {
		this.#large = this.#copyLarge();
		this.#highs.length = 0;
		this.#lows.length = 0;
		return this.#large;
	}

	clone(): BitmapSet {
		const copy = new BitmapSet(this.numbers);
		copy.merge(this);
		return copy;
	}

	merge(other: BitmapSet): void {
		if (other.#large) {
			this.#large =
				!this.#large && this.#lows.length === 0 ? other.#large.clone() : RoaringBitmap.combine(this.#toLarge(), other.#large, union);
			return;
		}
		for (let i = 0; i < other.#lows.length; i++) this.add(other.#highs[i]!, other.#lows[i]!);
	}

	/** Leaves only the numbers that are in both sets. */
	intersect(other: BitmapSet): void {
		this.#keep(other, intersection);
	}

	/** Leaves only the numbers that are not in the other set. */
	subtract(other: BitmapSet): void {
		this.#keep(other, difference);
	}

	#keep(other: BitmapSet, combination: Combination): void {
		if (this.#large) {
			this.#large = RoaringBitmap.combine(this.#large, other.#copyLarge(), combination);
			return;
		}
		let size = 0;
		for (let i = 0; i < this.#lows.length; i++) {
			const [high, low] = [this.#highs[i]!, this.#lows[i]!];
			if (other.#has(high, low) !== combination.both) continue;
			this.#highs[size] = high;
			this.#lows[size++] = low;
		}
		this.#highs.length = size;
		this.#lows.length = size;
	}

	/** Leaves the numbers that are in one of the sets but not in both. */
	exclude(other: BitmapSet): void {
		this.#large = RoaringBitmap.combine(this.#toLarge(), other.#copyLarge(), symmetricDifference);
	}

	/** How many numbers are in both sets. */
	countCommon(other: BitmapSet): number {
		if (this.#large && other.#large) return RoaringBitmap.combine(this.#large, other.#large, intersection).size;
		const [small, all] = this.#large ? [other, this] : [this, other];
		let count = 0;
		for (let i = 0; i < small.#lows.length; i++) if (all.#has(small.#highs[i]!, small.#lows[i]!)) count++;
		return count;
	}

	/** Looks for a number as it is after a cast to the type of the set. */
	has(high: number, low: number): boolean {
		const { bytes, signed } = this.numbers;
		if (bytes === 8) {
			if (signed && isLess(this.greatest(), { high, low })) return false;
			return this.#has(high, low);
		}
		if (isLess(this.greatest(), { high, low })) return false;
		if (this.#large) return this.#large.has(0, low);
		const shift = 32 - bytes * 8;
		return this.#has(0, signed ? ((low << shift) >> shift) >>> 0 : (low << shift) >>> shift);
	}

	/** A number of a short list without its sign. */
	#unsigned(place: number): Halves {
		const { bytes } = this.numbers;
		const low = this.#lows[place]!;
		return { high: this.#highs[place]!, low: bytes < 4 ? low & (2 ** (bytes * 8) - 1) : low };
	}

	least(): Halves {
		if (this.#large) return this.#large.least();
		if (this.#lows.length === 0) return { high: 0, low: 0 };
		return this.#lows.map((_, i) => this.#unsigned(i)).reduce((least, next) => (isLess(next, least) ? next : least));
	}

	greatest(): Halves {
		if (this.#large) return this.#large.greatest();
		return this.#lows.map((_, i) => this.#unsigned(i)).reduce((most, next) => (isLess(most, next) ? next : most), { high: 0, low: 0 });
	}

	/** The numbers from `start` on that are less than `end`. */
	range(start: Halves, end: Halves): BitmapSet {
		const result = new BitmapSet(this.numbers);
		if (!isLess(start, end)) return result;
		this.visit((high, low) => {
			// The upper half of a number is lost in short lists.
			const number = { high: this.#large ? high : 0, low };
			if (isLess(number, end)) {
				if (!isLess(number, start)) result.add(high, low);
				return true;
			}
			return !this.#large;
		});
		return result;
	}

	/** The least numbers from `start` on, but not more than `limit`. */
	limited(start: Halves, limit: number): BitmapSet {
		const result = new BitmapSet(this.numbers);
		if (limit === 0) return result;
		if (this.#large) {
			let count = 0;
			this.#large.visit((high, low) => {
				if (isLess({ high, low }, start)) return true;
				result.add(high, low);
				return ++count < limit;
			});
			return result;
		}
		const found = this.#lows.map((low, i) => ({ high: this.#highs[i]!, low })).filter(({ low }) => !isLess({ high: 0, low }, start));
		for (const number of limit < found.length ? this.#selectLeast(found, limit) : found) result.add(number.high, number.low);
		return result;
	}

	/** The `count` least numbers in the order in which selection leaves them. */
	#selectLeast(numbers: readonly Halves[], count: number): Halves[] {
		const flip = this.numbers.signed ? 0x80000000 : 0;
		const rank = ({ high, low }: Halves): Halves =>
			this.numbers.bytes === 8 ? { high: (high ^ flip) >>> 0, low } : { high: 0, low: (low ^ flip) >>> 0 };
		const sorted = [...numbers].sort((a, b) => (isLess(rank(a), rank(b)) ? -1 : 1));
		const ranks = new NumberList("u32");
		for (const number of numbers) ranks.push(sorted.indexOf(number));
		ranks.select(0, count);
		return Array.from({ length: count }, (_, i) => sorted[ranks.get(i) as number]!);
	}

	/** At most `limit` numbers without the first `offset` ones. */
	part(offset: number, limit: number): BitmapSet {
		const result = new BitmapSet(this.numbers);
		if (limit === 0 || offset >= this.size) return result;
		let place = 0;
		this.visit((high, low) => {
			if (place++ >= offset) result.add(high, low);
			return place - offset < limit;
		});
		return result;
	}

	/** Puts numbers in the place of others, one after the other, if those are there. */
	replace(from: readonly Halves[], to: readonly Halves[]): void {
		const large = this.#large ?? this.#toLarge();
		const upper = (high: number): number => (this.numbers.bytes === 8 ? high : 0);
		for (const [i, { high, low }] of from.entries()) {
			const next = to[i]!;
			if (high === next.high && low === next.low) continue;
			if (large.remove(upper(high), low)) large.add(upper(next.high), next.low);
		}
	}

	write(output: ByteWriter): void {
		if (this.#large) {
			output.u8(1);
			output.varUInt(this.#large.byteSize);
			this.#large.write(output);
			return;
		}
		output.u8(0);
		output.varUInt(this.#lows.length);
		for (let i = 0; i < this.#lows.length; i++) {
			const low = this.#lows[i]!;
			if (this.numbers.bytes === 1) output.u8(low & 0xff);
			else if (this.numbers.bytes === 2) output.u16(low & 0xffff);
			else output.u32(low);
			if (this.numbers.bytes === 8) output.u32(this.#highs[i]!);
		}
	}

	static read(input: ByteReader, numbers: SetNumbers): BitmapSet {
		const result = new BitmapSet(numbers);
		const { bytes, signed } = numbers;
		const kind = input.u8();
		if (kind === 1) {
			const content = new ByteReader(input.take(input.varUInt()));
			result.#large = RoaringBitmap.read(content, bytes === 8);
		} else if (kind === 0) {
			const size = input.varUInt();
			if (size > SMALL_SIZE) throw new DbError("INCORRECT_DATA", "Illegal size");
			const shift = 32 - bytes * 8;
			for (let i = 0; i < size; i++) {
				const low = bytes === 1 ? input.u8() : bytes === 2 ? input.u16() : input.u32();
				result.#lows.push(bytes < 4 && signed ? ((low << shift) >> shift) >>> 0 : low);
				result.#highs.push(bytes === 8 ? input.u32() : 0);
			}
		}
		return result;
	}
}

export function isLess(a: Halves, b: Halves): boolean {
	return a.high < b.high || (a.high === b.high && a.low < b.low);
}
