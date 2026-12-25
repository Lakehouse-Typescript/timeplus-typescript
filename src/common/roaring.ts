import { countBits } from "./bits.ts";
import type { ByteReader, ByteWriter } from "./bytes.ts";
import { DbError } from "./errors.ts";

/**
 * Compressed sets of integers with 32 or 64 bits ("roaring bitmaps"), and the portable form in which other programs write them. Numbers
 * with 64 bits are given as two halves; the upper one is 0 for numbers with 32 bits.
 */

/** Which numbers a combination of two sets has. */
export interface Combination {
	readonly onlyLeft: boolean;
	readonly both: boolean;
	readonly onlyRight: boolean;
}

export const intersection: Combination = { onlyLeft: false, both: true, onlyRight: false };
export const union: Combination = { onlyLeft: true, both: true, onlyRight: true };
export const difference: Combination = { onlyLeft: true, both: false, onlyRight: false };
export const symmetricDifference: Combination = { onlyLeft: true, both: false, onlyRight: true };

/** Up to so many numbers lie in a sorted list. More of them are kept as bits. */
const LIST_LIMIT = 4096;
const WORDS = 2048;

const COOKIE = 12346;
const COOKIE_WITH_RUNS = 12347;

/** A set of numbers with 16 bits. */
class Container {
	size = 0;
	#list: Uint16Array;
	#bits: Uint32Array | undefined;

	constructor(list = new Uint16Array(4), size = 0) {
		this.#list = list;
		this.size = size;
	}

	static fromBits(bits: Uint32Array): Container {
		const result = new Container();
		result.#bits = bits;
		for (let i = 0; i < WORDS; i++) result.size += countBits(bits[i]!);
		if (result.size <= LIST_LIMIT) result.#toList();
		return result;
	}

	/** The place of a number in the list, or of the next greater one. */
	#find(number: number): number {
		const list = this.#list;
		let low = 0;
		let high = this.size;
		if (high > 0 && list[high - 1]! < number) return high;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (list[middle]! < number) low = middle + 1;
			else high = middle;
		}
		return low;
	}

	has(number: number): boolean {
		if (this.#bits) return ((this.#bits[number >>> 5]! >>> (number & 31)) & 1) !== 0;
		const at = this.#find(number);
		return at < this.size && this.#list[at] === number;
	}

	add(number: number): void {
		if (this.#bits) {
			this.#addBit(this.#bits, number);
			return;
		}
		const at = this.#find(number);
		if (at < this.size && this.#list[at] === number) return;
		if (this.size === LIST_LIMIT) {
			this.#bits = this.#toBits();
			this.#list = new Uint16Array(0);
			this.#addBit(this.#bits, number);
			return;
		}
		if (this.size === this.#list.length) {
			const longer = new Uint16Array(Math.min(this.size * 2, LIST_LIMIT));
			longer.set(this.#list);
			this.#list = longer;
		}
		if (at < this.size) this.#list.copyWithin(at + 1, at, this.size);
		this.#list[at] = number;
		this.size++;
	}

	#addBit(bits: Uint32Array, number: number): void {
		const word = bits[number >>> 5]!;
		const bit = 1 << (number & 31);
		if ((word & bit) !== 0) return;
		bits[number >>> 5] = word | bit;
		this.size++;
	}

	/** Tells whether the number was there. */
	remove(number: number): boolean {
		if (!this.has(number)) return false;
		this.size--;
		if (this.#bits) {
			this.#bits[number >>> 5]! &= ~(1 << (number & 31));
			if (this.size <= LIST_LIMIT) this.#toList();
		} else {
			const at = this.#find(number);
			this.#list.copyWithin(at, at + 1, this.size + 1);
		}
		return true;
	}

	/** The numbers in their order. */
	list(): Uint16Array {
		if (!this.#bits) return this.#list.subarray(0, this.size);
		const list = new Uint16Array(this.size);
		for (let i = 0, at = 0; i < WORDS; i++) {
			for (let word = this.#bits[i]!; word !== 0; word &= word - 1) list[at++] = i * 32 + 31 - Math.clz32(word & -word);
		}
		return list;
	}

	#toList(): void {
		this.#list = this.list();
		this.#bits = undefined;
	}

	#toBits(): Uint32Array {
		if (this.#bits) return this.#bits;
		const bits = new Uint32Array(WORDS);
		for (let i = 0; i < this.size; i++) bits[this.#list[i]! >>> 5]! |= 1 << (this.#list[i]! & 31);
		return bits;
	}

	clone(): Container {
		const copy = new Container(this.#list.slice(), this.size);
		copy.#bits = this.#bits?.slice();
		return copy;
	}

	static combine(left: Container, right: Container, { onlyLeft, both, onlyRight }: Combination): Container {
		if (!left.#bits && !right.#bits && left.size + right.size <= LIST_LIMIT * 2) {
			return Container.#combineLists(left.list(), right.list(), onlyLeft, both, onlyRight);
		}
		// Without numbers that only one of them has, each number of a list can be looked up.
		if (!onlyRight && !left.#bits) return left.#filter(right, both);
		if (!onlyRight && !onlyLeft && !right.#bits) return right.#filter(left, both);
		const a = left.#toBits();
		const b = right.#toBits();
		const bits = new Uint32Array(WORDS);
		const [leftMask, bothMask, rightMask] = [onlyLeft ? -1 : 0, both ? -1 : 0, onlyRight ? -1 : 0];
		for (let i = 0; i < WORDS; i++) {
			const [x, y] = [a[i]!, b[i]!];
			bits[i] = (x & ~y & leftMask) | (x & y & bothMask) | (~x & y & rightMask);
		}
		return Container.fromBits(bits);
	}

	#filter(other: Container, wanted: boolean): Container {
		const list = this.list();
		const result = new Uint16Array(list.length);
		let size = 0;
		for (let i = 0; i < list.length; i++) if (other.has(list[i]!) === wanted) result[size++] = list[i]!;
		return new Container(result, size);
	}

	static #combineLists(a: Uint16Array, b: Uint16Array, onlyLeft: boolean, both: boolean, onlyRight: boolean): Container {
		const list = new Uint16Array(a.length + b.length);
		let size = 0;
		let i = 0;
		let j = 0;
		while (i < a.length || j < b.length) {
			const x = i < a.length ? a[i]! : 65536;
			const y = j < b.length ? b[j]! : 65536;
			if (x < y ? onlyLeft : x > y ? onlyRight : both) list[size++] = Math.min(x, y);
			if (x <= y) i++;
			if (y <= x) j++;
		}
		const result = new Container(list, size);
		if (size > LIST_LIMIT) {
			result.#bits = result.#toBits();
			result.#list = new Uint16Array(0);
		}
		return result;
	}

	get byteSize(): number {
		return this.#bits ? WORDS * 4 : this.size * 2;
	}

	write(output: ByteWriter): void {
		output.raw(this.#bits ?? this.#list.subarray(0, this.size));
	}

	static read(input: ByteReader, size: number, hasRuns: boolean): Container {
		if (hasRuns) {
			const result = new Container();
			for (let runs = input.u16(); runs > 0; runs--) {
				const start = input.u16();
				const end = start + input.u16();
				for (let number = start; number <= end; number++) result.add(number);
			}
			return result;
		}
		if (size > LIST_LIMIT) return Container.fromBits(new Uint32Array(input.take(WORDS * 4).slice().buffer));
		return new Container(new Uint16Array(input.take(size * 2).slice().buffer), size);
	}
}

/** A set of numbers with 32 bits. */
class Bitmap {
	readonly #containers = new Map<number, Container>();
	/** The upper halves of the numbers in their order, as long as no new one has come. */
	#keys: number[] | undefined;
	#lastKey = -1;
	#last: Container | undefined;

	get size(): number {
		let size = 0;
		for (const container of this.#containers.values()) size += container.size;
		return size;
	}

	/** The containers in the order of their numbers. */
	*#sorted(): Iterable<[number, Container]> {
		this.#keys ??= [...this.#containers.keys()].sort((a, b) => a - b);
		for (const key of this.#keys) yield [key, this.#containers.get(key)!];
	}

	#put(key: number, container: Container): void {
		if (container.size === 0) return;
		if (!this.#containers.has(key)) this.#keys = undefined;
		this.#containers.set(key, container);
	}

	add(number: number): void {
		const key = number >>> 16;
		if (key !== this.#lastKey) {
			let container = this.#containers.get(key);
			if (!container) {
				container = new Container();
				this.#containers.set(key, container);
				this.#keys = undefined;
			}
			this.#lastKey = key;
			this.#last = container;
		}
		this.#last!.add(number & 0xffff);
	}

	has(number: number): boolean {
		return this.#containers.get(number >>> 16)?.has(number & 0xffff) ?? false;
	}

	remove(number: number): boolean {
		const key = number >>> 16;
		const container = this.#containers.get(key);
		if (!container?.remove(number & 0xffff)) return false;
		if (container.size === 0) {
			this.#containers.delete(key);
			this.#keys = undefined;
			this.#lastKey = -1;
		}
		return true;
	}

	/** Goes through the numbers in their order as long as `visit` gives true. */
	visit(visit: (number: number) => boolean): boolean {
		for (const [key, container] of this.#sorted()) {
			for (const low of container.list()) if (!visit(key * 65536 + low)) return false;
		}
		return true;
	}

	least(): number | undefined {
		for (const [key, container] of this.#sorted()) return key * 65536 + container.list()[0]!;
		return undefined;
	}

	greatest(): number | undefined {
		const key = Math.max(-1, ...this.#containers.keys());
		return key < 0 ? undefined : key * 65536 + this.#containers.get(key)!.list().at(-1)!;
	}

	clone(): Bitmap {
		const copy = new Bitmap();
		for (const [key, container] of this.#containers) copy.#put(key, container.clone());
		return copy;
	}

	static combine(left: Bitmap, right: Bitmap, combination: Combination): Bitmap {
		const result = new Bitmap();
		for (const [key, container] of left.#containers) {
			const other = right.#containers.get(key);
			if (other) result.#put(key, Container.combine(container, other, combination));
			else if (combination.onlyLeft) result.#put(key, container.clone());
		}
		if (combination.onlyRight) {
			for (const [key, container] of right.#containers) if (!left.#containers.has(key)) result.#put(key, container.clone());
		}
		return result;
	}

	get byteSize(): number {
		let size = 8;
		for (const container of this.#containers.values()) size += 8 + container.byteSize;
		return size;
	}

	write(output: ByteWriter): void {
		const count = this.#containers.size;
		output.u32(COOKIE);
		output.u32(count);
		for (const [key, container] of this.#sorted()) {
			output.u16(key);
			output.u16(container.size - 1);
		}
		let start = 8 + 8 * count;
		for (const [, container] of this.#sorted()) {
			output.u32(start);
			start += container.byteSize;
		}
		for (const [, container] of this.#sorted()) container.write(output);
	}

	static read(input: ByteReader): Bitmap {
		const cookie = input.u32();
		const hasRuns = (cookie & 0xffff) === COOKIE_WITH_RUNS;
		if (!hasRuns && cookie !== COOKIE) throw new DbError("CORRUPTED_DATA", "Cannot read a bitmap: its first bytes are wrong");
		const count = hasRuns ? (cookie >>> 16) + 1 : input.u32();
		const runs = hasRuns ? input.take((count + 7) >> 3).slice() : undefined;
		const heads = Array.from({ length: count }, () => ({ key: input.u16(), size: input.u16() + 1 }));
		if (!hasRuns || count >= 4) input.take(4 * count);
		const result = new Bitmap();
		for (const [i, { key, size }] of heads.entries()) {
			result.#put(key, Container.read(input, size, runs !== undefined && ((runs[i >> 3]! >> (i & 7)) & 1) === 1));
		}
		return result;
	}
}

export class RoaringBitmap {
	/** Whether the numbers have 64 bits. They are given as two unsigned halves. */
	readonly isWide: boolean;
	/** The sets of the lower halves for each upper half. They stay when they get empty, as in Proton. */
	readonly #parts = new Map<number, Bitmap>();
	#lastHigh = -1;
	#last: Bitmap | undefined;

	constructor(isWide: boolean) {
		this.isWide = isWide;
		if (!isWide) this.#parts.set(0, new Bitmap());
	}

	get size(): number {
		let size = 0;
		for (const part of this.#parts.values()) size += part.size;
		return size;
	}

	#sorted(): [number, Bitmap][] {
		return [...this.#parts].sort(([a], [b]) => a - b);
	}

	add(high: number, low: number): void {
		if (high !== this.#lastHigh) {
			let part = this.#parts.get(high);
			if (!part) {
				part = new Bitmap();
				this.#parts.set(high, part);
			}
			this.#lastHigh = high;
			this.#last = part;
		}
		this.#last!.add(low);
	}

	has(high: number, low: number): boolean {
		return this.#parts.get(high)?.has(low) ?? false;
	}

	/** Tells whether the number was there. */
	remove(high: number, low: number): boolean {
		return this.#parts.get(high)?.remove(low) ?? false;
	}

	/** Goes through the numbers in their order as long as `visit` gives true. */
	visit(visit: (high: number, low: number) => boolean): void {
		for (const [high, part] of this.#sorted()) if (!part.visit((low) => visit(high, low))) return;
	}

	/** The least number, or the greatest possible one for an empty set. */
	least(): { high: number; low: number } {
		for (const [high, part] of this.#sorted()) {
			const low = part.least();
			if (low !== undefined) return { high, low };
		}
		return { high: this.isWide ? 0xffffffff : 0, low: 0xffffffff };
	}

	/** The greatest number, or 0 for an empty set. */
	greatest(): { high: number; low: number } {
		for (const [high, part] of this.#sorted().reverse()) {
			const low = part.greatest();
			if (low !== undefined) return { high, low };
		}
		return { high: 0, low: 0 };
	}

	clone(): RoaringBitmap {
		const copy = new RoaringBitmap(this.isWide);
		for (const [high, part] of this.#parts) copy.#parts.set(high, part.clone());
		return copy;
	}

	static combine(left: RoaringBitmap, right: RoaringBitmap, combination: Combination): RoaringBitmap {
		const result = new RoaringBitmap(left.isWide);
		const empty = new Bitmap();
		for (const [high, part] of left.#parts) {
			result.#parts.set(high, Bitmap.combine(part, right.#parts.get(high) ?? empty, combination));
		}
		if (combination.onlyRight) {
			for (const [high, part] of right.#parts) if (!left.#parts.has(high)) result.#parts.set(high, part.clone());
		}
		return result;
	}

	get byteSize(): number {
		let size = this.isWide ? 8 : 0;
		for (const part of this.#parts.values()) size += (this.isWide ? 4 : 0) + part.byteSize;
		return size;
	}

	write(output: ByteWriter): void {
		if (this.isWide) output.u64(BigInt(this.#parts.size));
		for (const [high, part] of this.#sorted()) {
			if (this.isWide) output.u32(high);
			part.write(output);
		}
	}

	static read(input: ByteReader, isWide: boolean): RoaringBitmap {
		const result = new RoaringBitmap(isWide);
		const count = isWide ? Number(input.u64()) : 1;
		for (let i = 0; i < count; i++) {
			const high = isWide ? input.u32() : 0;
			result.#parts.set(high, Bitmap.read(input));
		}
		return result;
	}
}
