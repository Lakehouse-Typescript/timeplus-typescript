/**
 * The open hash tables of Proton, from keys to the numbers of groups. Rows leave `GROUP BY` and some joins in the order in which keys lie
 * in these tables, so sizes, collisions and growth have to be the same. A key of zeros is kept apart and comes first.
 */
import type { StringBuilder } from "../../columns/index.ts";
import { crc32cWords, intHash64Words } from "../../common/hash/index.ts";
import { bytesHash } from "./hashes.ts";

/** Where keys lie when one table is split into many: see {@link KeyTable.places}. */
export interface Places {
	/** The hash of each group. */
	readonly hashes: Int32Array;
	/** The table that has the group, if there are several for one hash; those of {@link APART} have no cell in any. */
	readonly tables: Uint8Array;
}

/** Groups that stand before those in tables: null and then the key of zeros. */
export const APART = { null: 0, zero: 1, tables: 2 } as const;

/** Up to this degree most tables grow four times at once. */
const FAST_GROWTH_DEGREE = 23;
export const FIRST_DEGREE = 8;
/** Keys that are looked for together. */
const BATCH = 256;

/** Tables of dictionaries are filled up to this part of their cells, and grow in smaller steps from this degree on. */
export interface LoadLimit {
	readonly maxLoad: number;
}
const SLOW_GROWTH_DEGREE = 19;

/** From this degree on each of many tables that keep keys together grows only by two. */
const SPLIT_GROWTH_DEGREE = 15;

/** How a table grows: four times at once while it is small, or always by two, as tables of strings do. */
export type Growth = "fast" | "split" | "smooth" | LoadLimit;

export function nextDegree(degree: number, growth: Growth): number {
	if (growth === "smooth") return degree + 1;
	const slowFrom = growth === "fast" ? FAST_GROWTH_DEGREE : growth === "split" ? SPLIT_GROWTH_DEGREE : SLOW_GROWTH_DEGREE;
	return degree + (degree >= slowFrom ? 1 : 2);
}

/** How many keys a table of this size holds before it grows. */
const keysIn = (degree: number, growth: Growth): number =>
	typeof growth === "string" ? 1 << (degree - 1) : Math.floor(2 ** degree * growth.maxLoad);

/** The size that Proton takes if it knows the number of keys before. */
export function degreeFor(count: number, growth: Growth = "fast"): number {
	if (count <= 1) return FIRST_DEGREE;
	const degree = 31 - Math.clz32(count - 1) + 2;
	if (typeof growth === "string" || degree < FIRST_DEGREE) return Math.max(FIRST_DEGREE, degree);
	return 2 ** (degree - 1) * growth.maxLoad < count ? degree : degree - 1;
}

/** The number of cells that a table has once so many keys came. */
export function cellsFor(count: number, growth: Growth = "fast"): number {
	let degree = FIRST_DEGREE;
	while (count > keysIn(degree, growth)) degree = nextDegree(degree, growth);
	return 1 << degree;
}

/** The hash of the words of a key. */
export type WordsHash = (words: Int32Array, at: number) => number;

/**
 * Keys of a fixed number of 32-bit words. Each cell is the words of the key, the hash, and the number of the group plus one; a cell
 * whose number is 0 is empty.
 */
export class WordsMap {
	readonly width: number;
	readonly #hash: WordsHash;
	readonly #growth: Growth;
	#degree = FIRST_DEGREE;
	#limit: number;
	#cells: Int32Array;
	#zero = -1;
	/** Number of keys. */
	size = 0;

	constructor(width: number, hash: WordsHash, growth: Growth = "fast") {
		this.width = width;
		this.#hash = hash;
		this.#growth = growth;
		this.#limit = keysIn(FIRST_DEGREE, growth);
		this.#cells = new Int32Array((width + 2) << FIRST_DEGREE);
	}

	/** Number of cells. */
	get capacity(): number {
		return 1 << this.#degree;
	}

	get byteSize(): number {
		return this.#cells.byteLength;
	}

	#isZero(words: Int32Array, at: number): boolean {
		for (let i = 0; i < this.width; i++) if (words[at + i] !== 0) return false;
		return true;
	}

	/** Where the cell of a key begins, or the empty cell where it belongs. */
	#seek(words: Int32Array, at: number, hash: number): number {
		const cells = this.#cells;
		const width = this.width;
		const step = width + 2;
		const mask = (1 << this.#degree) - 1;
		let place = hash & mask;
		search: for (; ; place = (place + 1) & mask) {
			const cell = place * step;
			if (cells[cell + width + 1] === 0) return cell;
			if (cells[cell + width] !== hash) continue;
			for (let i = 0; i < width; i++) if (cells[cell + i] !== words[at + i]) continue search;
			return cell;
		}
	}

	/** The group of a key. A new key gets the group `next`. */
	add(words: Int32Array, at: number, next: number): number {
		const width = this.width;
		if (words[at] === 0 && this.#isZero(words, at)) {
			if (this.#zero < 0) {
				this.#zero = next;
				this.size++;
			}
			return this.#zero;
		}
		const hash = this.#hash(words, at) | 0;
		const cell = this.#seek(words, at, hash);
		const cells = this.#cells;
		const known = cells[cell + width + 1]!;
		if (known !== 0) return known - 1;
		for (let i = 0; i < width; i++) cells[cell + i] = words[at + i]!;
		cells[cell + width] = hash;
		cells[cell + width + 1] = next + 1;
		if (++this.size > this.#limit) this.#grow(nextDegree(this.#degree, this.#growth));
		return next;
	}

	/** The group of a key, or -1. */
	find(words: Int32Array, at: number): number {
		if (words[at] === 0 && this.#isZero(words, at)) return this.#zero;
		return this.#cells[this.#seek(words, at, this.#hash(words, at) | 0) + this.width + 1]! - 1;
	}

	#grow(degree: number): void {
		const width = this.width;
		const step = width + 2;
		const old = step << this.#degree;
		this.#degree = degree;
		this.#limit = keysIn(degree, this.#growth);
		const cells = new Int32Array(step << degree);
		cells.set(this.#cells);
		this.#cells = cells;
		// keys move to the right where they have to; those that had wrapped around to the start follow at the end
		for (let cell = 0; cell < old || cells[cell + width + 1] !== 0; cell += step) {
			const group = cells[cell + width + 1]!;
			if (group === 0) continue;
			const target = this.#seek(cells, cell, cells[cell + width]!);
			if (cells[target + width + 1] !== 0) continue;
			for (let i = 0; i < step; i++) {
				cells[target + i] = cells[cell + i]!;
				cells[cell + i] = 0;
			}
		}
	}

	reserve(count: number): void {
		const degree = degreeFor(count, this.#growth);
		if (degree > this.#degree) this.#grow(degree);
	}

	places({ hashes, tables }: Places, table: number = APART.tables): void {
		const cells = this.#cells;
		const step = this.width + 2;
		for (let i = step - 1; i < cells.length; i += step) {
			const group = cells[i]! - 1;
			if (group < 0) continue;
			hashes[group] = cells[i - 1]!;
			tables[group] = table;
		}
		if (this.#zero < 0) return;
		hashes[this.#zero] = this.#hash(new Int32Array(this.width), 0);
		tables[this.#zero] = APART.zero;
	}

	/** Writes the groups in the order of the table to `out`, beginning at `at`. Returns the place after the last. */
	order(out: Uint32Array, at: number): number {
		if (this.#zero >= 0) out[at++] = this.#zero;
		const cells = this.#cells;
		const step = this.width + 2;
		for (let i = step - 1; i < cells.length; i += step) if (cells[i] !== 0) out[at++] = cells[i]! - 1;
		return at;
	}
}

/** Keys of one 64-bit word. Each cell is the two halves of the key and the number of the group plus one. */
export class NumberMap {
	readonly #growth: Growth;
	readonly #better: boolean;
	#degree = FIRST_DEGREE;
	#limit: number;
	#cells = new Int32Array(3 << FIRST_DEGREE);
	#zero = -1;
	readonly #places = new Int32Array(BATCH);
	/** Something out of the cells that were read ahead, so that this is not left out as useless. */
	readAhead = 0;
	size = 0;

	/** `better` takes a hash that spreads keys more evenly. */
	constructor(growth: Growth = "fast", better = false) {
		this.#growth = growth;
		this.#limit = keysIn(FIRST_DEGREE, growth);
		this.#better = better;
	}

	/** Number of cells. */
	get capacity(): number {
		return 1 << this.#degree;
	}

	get byteSize(): number {
		return this.#cells.byteLength;
	}

	#hashOf(low: number, high: number): number {
		return this.#better ? intHash64Words(low, high) : crc32cWords(-1, low, high);
	}

	#seek(low: number, high: number): number {
		const cells = this.#cells;
		const mask = (1 << this.#degree) - 1;
		let place = this.#hashOf(low, high) & mask;
		for (;;) {
			const cell = 3 * place;
			if (cells[cell] === low && cells[cell + 1] === high) return cell;
			if (cells[cell + 2] === 0) return cell;
			place = (place + 1) & mask;
		}
	}

	/** The group of a key. A new key gets the group `next`. */
	add(low: number, high: number, next: number): number {
		if ((low | high) === 0) {
			if (this.#zero < 0) {
				this.#zero = next;
				this.size++;
			}
			return this.#zero;
		}
		const cell = this.#seek(low, high);
		const cells = this.#cells;
		const known = cells[cell + 2]!;
		if (known !== 0) return known - 1;
		cells[cell] = low;
		cells[cell + 1] = high;
		cells[cell + 2] = next + 1;
		if (++this.size > this.#limit) this.#grow(nextDegree(this.#degree, this.#growth));
		return next;
	}

	/**
	 * The groups of many keys with two words each. New ones get the groups from `next` on, and their rows go to `fresh`. Returns the
	 * number of new keys.
	 */
	addAll(words: Int32Array, rows: number, groups: Uint32Array, next: number, fresh: Uint32Array): number {
		let added = 0;
		for (let start = 0; start < rows; start += BATCH) {
			const end = Math.min(rows, start + BATCH);
			if (this.size + BATCH <= this.#limit) {
				added = this.#addBatch(words, start, end, groups, next, fresh, added);
				continue;
			}
			// the table may grow meanwhile
			for (let row = start; row < end; row++) {
				const group = this.add(words[2 * row]!, words[2 * row + 1]!, next + added);
				groups[row] = group;
				if (group === next + added) fresh[added++] = row;
			}
		}
		return added;
	}

	#addBatch(words: Int32Array, start: number, end: number, groups: Uint32Array, next: number, fresh: Uint32Array, added: number): number {
		const cells = this.#cells;
		const places = this.#touch(words, start, end);
		let lastLow = 0;
		let lastHigh = 0;
		for (let row = start; row < end; row++) {
			const low = words[2 * row]!;
			const high = words[2 * row + 1]!;
			if ((low | high) === 0) {
				groups[row] = this.add(0, 0, next + added);
				if (groups[row] === next + added) fresh[added++] = row;
				continue;
			}
			if (low === lastLow && high === lastHigh && row > start) {
				groups[row] = groups[row - 1]!;
				continue;
			}
			lastLow = low;
			lastHigh = high;
			for (let cell = places[row - start]!; ; cell = cell + 3 === cells.length ? 0 : cell + 3) {
				const known = cells[cell + 2]!;
				if (known === 0) {
					cells[cell] = low;
					cells[cell + 1] = high;
					cells[cell + 2] = next + added + 1;
					groups[row] = next + added;
					fresh[added++] = row;
					this.size++;
					break;
				}
				if (cells[cell] === low && cells[cell + 1] === high) {
					groups[row] = known - 1;
					break;
				}
			}
		}
		return added;
	}

	/** Finds where the search for each key starts, and reads these cells: when they are needed they are in the cache of the processor. */
	#touch(words: Int32Array, start: number, end: number): Int32Array {
		const cells = this.#cells;
		const places = this.#places;
		const mask = (1 << this.#degree) - 1;
		if (this.#better)
			for (let row = start; row < end; row++) places[row - start] = 3 * (intHash64Words(words[2 * row]!, words[2 * row + 1]!) & mask);
		else {
			// Often the same key comes many times in a row.
			let low = words[2 * start]!;
			let high = words[2 * start + 1]!;
			let place = 3 * (crc32cWords(-1, low, high) & mask);
			for (let row = start; row < end; row++) {
				if (words[2 * row] !== low || words[2 * row + 1] !== high) {
					low = words[2 * row]!;
					high = words[2 * row + 1]!;
					place = 3 * (crc32cWords(-1, low, high) & mask);
				}
				places[row - start] = place;
			}
		}
		let read = 0;
		for (let i = 0; i < end - start; i++) read ^= cells[places[i]!]!;
		this.readAhead = read;
		return places;
	}

	/** The group of a key, or -1. */
	find(low: number, high: number): number {
		if ((low | high) === 0) return this.#zero;
		return this.#cells[this.#seek(low, high) + 2]! - 1;
	}

	/** Writes the group of each key to `groups`, or -1 as a number without a sign. */
	findAll(words: Int32Array, rows: number, groups: Uint32Array): void {
		const cells = this.#cells;
		for (let start = 0; start < rows; start += BATCH) {
			const end = Math.min(rows, start + BATCH);
			const places = this.#touch(words, start, end);
			for (let row = start; row < end; row++) {
				const low = words[2 * row]!;
				const high = words[2 * row + 1]!;
				let cell = places[row - start]!;
				while (cells[cell + 2] !== 0 && (cells[cell] !== low || cells[cell + 1] !== high)) cell = cell + 3 === cells.length ? 0 : cell + 3;
				groups[row] = (low | high) === 0 ? this.#zero : cells[cell + 2]! - 1;
			}
		}
	}

	#grow(degree: number): void {
		const old = 3 << this.#degree;
		this.#degree = degree;
		this.#limit = keysIn(degree, this.#growth);
		const cells = new Int32Array(3 << degree);
		cells.set(this.#cells);
		this.#cells = cells;
		// keys move to the right where they have to; those that had wrapped around to the start follow at the end
		for (let cell = 0; cell < old || cells[cell + 2] !== 0; cell += 3) {
			const group = cells[cell + 2]!;
			if (group === 0) continue;
			const low = cells[cell]!;
			const high = cells[cell + 1]!;
			const target = this.#seek(low, high);
			if (cells[target + 2] !== 0) continue;
			cells[target] = low;
			cells[target + 1] = high;
			cells[target + 2] = group;
			cells[cell] = 0;
			cells[cell + 1] = 0;
			cells[cell + 2] = 0;
		}
	}

	reserve(count: number): void {
		const degree = degreeFor(count, this.#growth);
		if (degree > this.#degree) this.#grow(degree);
	}

	/** The two words and the group of each key. */
	entries(): { words: Int32Array; groups: Uint32Array } {
		const words = new Int32Array(2 * this.size);
		const groups = new Uint32Array(this.size);
		let count = 0;
		if (this.#zero >= 0) groups[count++] = this.#zero;
		const cells = this.#cells;
		for (let i = 0; i < cells.length; i += 3) {
			if (cells[i + 2] === 0) continue;
			words[2 * count] = cells[i]!;
			words[2 * count + 1] = cells[i + 1]!;
			groups[count++] = cells[i + 2]! - 1;
		}
		return { words, groups };
	}

	places({ hashes, tables }: Places, table: number = APART.tables): void {
		const cells = this.#cells;
		for (let i = 0; i < cells.length; i += 3) {
			const group = cells[i + 2]! - 1;
			if (group < 0) continue;
			hashes[group] = this.#hashOf(cells[i]!, cells[i + 1]!);
			tables[group] = table;
		}
		if (this.#zero < 0) return;
		hashes[this.#zero] = this.#hashOf(0, 0);
		tables[this.#zero] = APART.zero;
	}

	/** Writes the groups in the order of the table to `out`, beginning at `at`. Returns the place after the last. */
	order(out: Uint32Array, at: number): number {
		if (this.#zero >= 0) out[at++] = this.#zero;
		const cells = this.#cells;
		for (let i = 2; i < cells.length; i += 3) if (cells[i] !== 0) out[at++] = cells[i]! - 1;
		return at;
	}
}

/** The hash of the bytes `[start, end)`. */
export type BytesHash = (bytes: Uint8Array, start: number, end: number) => number;

/** Strings, or values written as bytes. Each cell is the hash and the number of the group plus one. The bytes lie elsewhere. */
export class BytesMap {
	/** The key of each group. Who adds a key to the map has to append it here. */
	readonly keys: StringBuilder;
	readonly #growth: Growth;
	readonly #hash: BytesHash;
	#degree = FIRST_DEGREE;
	#limit: number;
	#cells = new Int32Array(2 << FIRST_DEGREE);
	#zero = -1;
	size = 0;

	constructor(keys: StringBuilder, growth: Growth = "fast", hash: BytesHash = bytesHash) {
		this.keys = keys;
		this.#growth = growth;
		this.#limit = keysIn(FIRST_DEGREE, growth);
		this.#hash = hash;
	}

	/** Number of cells. */
	get capacity(): number {
		return 1 << this.#degree;
	}

	get byteSize(): number {
		return this.#cells.byteLength;
	}

	#seek(bytes: Uint8Array, start: number, end: number, hash: number): number {
		const cells = this.#cells;
		const { offsets, chars } = this.keys;
		const mask = (1 << this.#degree) - 1;
		const length = end - start;
		let place = hash & mask;
		search: for (; ; place = (place + 1) & mask) {
			const group = cells[2 * place + 1]! - 1;
			if (group < 0) return place;
			if (cells[2 * place] !== hash) continue;
			const from = offsets[group]!;
			if (offsets[group + 1]! - from !== length) continue;
			for (let i = 0; i < length; i++) if (chars[from + i] !== bytes[start + i]) continue search;
			return place;
		}
	}

	/** The group of bytes `[start, end)`. New ones get the group `next`. */
	add(bytes: Uint8Array, start: number, end: number, next: number): number {
		if (start === end) {
			if (this.#zero < 0) {
				this.#zero = next;
				this.size++;
			}
			return this.#zero;
		}
		const hash = this.#hash(bytes, start, end);
		const place = this.#seek(bytes, start, end, hash);
		const cells = this.#cells;
		const known = cells[2 * place + 1]!;
		if (known !== 0) return known - 1;
		cells[2 * place] = hash;
		cells[2 * place + 1] = next + 1;
		if (++this.size > this.#limit) this.#grow(nextDegree(this.#degree, this.#growth));
		return next;
	}

	/** The group of bytes `[start, end)`, or -1. */
	find(bytes: Uint8Array, start: number, end: number): number {
		if (start === end) return this.#zero;
		return this.#cells[2 * this.#seek(bytes, start, end, this.#hash(bytes, start, end)) + 1]! - 1;
	}

	#grow(degree: number): void {
		const old = 1 << this.#degree;
		this.#degree = degree;
		this.#limit = keysIn(degree, this.#growth);
		const cells = new Int32Array(2 << degree);
		cells.set(this.#cells);
		this.#cells = cells;
		const mask = (1 << degree) - 1;
		for (let place = 0; place < old || cells[2 * place + 1] !== 0; place++) {
			const group = cells[2 * place + 1]!;
			if (group === 0) continue;
			const hash = cells[2 * place]!;
			let target = hash & mask;
			while (cells[2 * target + 1] !== 0 && cells[2 * target + 1] !== group) target = (target + 1) & mask;
			if (cells[2 * target + 1] === group) continue;
			cells[2 * target] = hash;
			cells[2 * target + 1] = group;
			cells[2 * place] = 0;
			cells[2 * place + 1] = 0;
		}
	}

	reserve(count: number): void {
		const degree = degreeFor(count, this.#growth);
		if (degree > this.#degree) this.#grow(degree);
	}

	places({ hashes, tables }: Places, table: number = APART.tables): void {
		const cells = this.#cells;
		for (let i = 0; i < cells.length; i += 2) {
			const group = cells[i + 1]! - 1;
			if (group < 0) continue;
			hashes[group] = cells[i]!;
			tables[group] = table;
		}
		if (this.#zero < 0) return;
		hashes[this.#zero] = 0;
		tables[this.#zero] = APART.zero;
	}

	order(out: Uint32Array, at: number): number {
		if (this.#zero >= 0) out[at++] = this.#zero;
		const cells = this.#cells;
		for (let i = 1; i < cells.length; i += 2) if (cells[i] !== 0) out[at++] = cells[i]! - 1;
		return at;
	}
}
