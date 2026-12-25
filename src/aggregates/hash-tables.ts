/**
 * The open hash tables of Proton. States and results come in the order in which keys lie in these tables, so sizes, collisions and growth
 * have to be the same. A key of zeros is kept apart and comes first.
 */
import type { Column, ColumnVector } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { crc32cWords, hash128to64, high, intHash64Words } from "../common/hash/index.ts";
import { NearGroups } from "../common/near-numbers.ts";
import { grown } from "./support.ts";

/** Up to this degree tables grow four times at once. */
const FAST_GROWTH_DEGREE = 23;

/** The degree of a table for `count` keys, as Proton chooses it when it knows the number before. */
export function degreeFor(count: number, initial: number): number {
	return count <= 1 ? initial : Math.max(initial, 31 - Math.clz32(count - 1) + 2);
}

/** `self` takes the key as its own hash. `none` is for keys that are hashes themselves; such tables only double when they grow. */
export type WordHash = "intHash64" | "crc32" | "self" | "none";

/** So many rows are looked at together. */
const BATCH = 256;
const batch = { lows: new Int32Array(BATCH), tops: new Int32Array(BATCH), hashes: new Int32Array(BATCH) };

/** With fewer rows it is not worth it to look for keys that are close to each other. */
const LEAST_FOR_NEAR = 1024;
let groups = new Uint32Array(0);
let fresh = new Uint32Array(0);

/** Keeps words that were only looked at to have them near, so that this is not left out as useless. */
export const loaded = { word: 0 };

/** Takes the keys of rows and their hashes into {@link batch}, without those that are the same as the one before. Gives how many there are. */
function takeBatch(words: Int32Array, start: number, end: number, kind: WordHash): number {
	const { lows, tops, hashes } = batch;
	let count = 0;
	let lastLow = 0;
	let lastTop = 0;
	for (let row = start; row < end; row++) {
		const low = words[2 * row]!;
		const top = words[2 * row + 1]!;
		if (low === lastLow && top === lastTop && row > start) continue;
		lows[count] = low;
		tops[count++] = top;
		lastLow = low;
		lastTop = top;
	}
	if (kind === "crc32") for (let i = 0; i < count; i++) hashes[i] = crc32cWords(-1, lows[i]!, tops[i]!);
	else if (kind === "intHash64") for (let i = 0; i < count; i++) hashes[i] = intHash64Words(lows[i]!, tops[i]!);
	else hashes.set(lows.subarray(0, count));
	return count;
}

/** The table of numbers with up to 64 bits, given as words. Numbers with fewer bits are filled up with zeros. */
export class WordTable {
	readonly #initial: number;
	readonly #hashKind: WordHash;
	#degree: number;
	/** Two words for each place. */
	#cells: Int32Array;
	/** For maps, the number of the key in each place. Keys are numbered as they come. */
	#numbers: Int32Array | undefined;
	#zeroNumber = -1;
	#hasZero = false;
	/** Has all keys instead of the cells, as long as they are close to each other and nobody wants to know more than how many there are. */
	#near: NearGroups | undefined;
	/** With the key of zeros. */
	size = 0;

	constructor(degree = 8, hash: WordHash = "intHash64", numbered = false) {
		this.#initial = degree;
		this.#degree = degree;
		this.#hashKind = hash;
		this.#cells = new Int32Array(2 << degree);
		if (numbered) this.#numbers = new Int32Array(1 << degree);
	}

	#hash(low: number, top: number): number {
		const kind = this.#hashKind;
		return kind === "crc32" ? crc32cWords(-1, low, top) : kind === "intHash64" ? intHash64Words(low, top) : low;
	}

	/** The place of a key or the empty place where it belongs. */
	#find(low: number, top: number, hash: number): number {
		const cells = this.#cells;
		const mask = (1 << this.#degree) - 1;
		let place = hash & mask;
		for (;;) {
			const l = cells[2 * place]!;
			const h = cells[2 * place + 1]!;
			if ((l === low && h === top) || (l | h) === 0) return place;
			place = (place + 1) & mask;
		}
	}

	#leaveNear(): void {
		const near = this.#near!;
		this.#near = undefined;
		const count = this.size;
		this.size = 0;
		near.each(count, (key) => this.add(key, 0));
	}

	#addNear(words: Int32Array, rows: number): boolean {
		if (this.size === 0 && rows >= LEAST_FOR_NEAR && !this.#numbers) this.#near = new NearGroups();
		if (!this.#near) return false;
		if (groups.length < rows) {
			groups = new Uint32Array(rows);
			fresh = new Uint32Array(rows);
		}
		const added = this.#near.addAll(words, rows, groups, this.size, fresh, this.size);
		if (added >= 0) this.size += added;
		else this.#leaveNear();
		return added >= 0;
	}

	/** Returns true if the key was not there. */
	add(low: number, top: number): boolean {
		if (this.#near) this.#leaveNear();
		if ((low | top) === 0) {
			if (this.#hasZero) return false;
			this.#hasZero = true;
			this.#zeroNumber = this.size++;
			return true;
		}
		const cells = this.#cells;
		const place = this.#find(low, top, this.#hash(low, top));
		if ((cells[2 * place]! | cells[2 * place + 1]!) !== 0) return false;
		cells[2 * place] = low;
		cells[2 * place + 1] = top;
		if (this.#numbers) this.#numbers[place] = this.size;
		if (++this.size > 1 << (this.#degree - 1)) this.#growOnce();
		return true;
	}

	/** Adds the keys of rows `[start, end)`, which are given as two words for each row. */
	addRows(words: Int32Array, start: number, end: number): void {
		if (this.#addNear(words.subarray(2 * start, 2 * end), end - start)) return;
		for (let row = start; row < end; row += BATCH) this.#addBatch(takeBatch(words, row, Math.min(row + BATCH, end), this.#hashKind));
	}

	#addBatch(count: number): void {
		const { lows, tops, hashes } = batch;
		let cells = this.#cells;
		let mask = (1 << this.#degree) - 1;
		// The processor loads many places at the same time if nothing depends on what they have.
		let seen = 0;
		for (let i = 0; i < count; i++) seen |= cells[2 * (hashes[i]! & mask)]!;
		loaded.word = seen;
		for (let i = 0; i < count; i++) {
			const low = lows[i]!;
			const top = tops[i]!;
			if ((low | top) === 0) {
				this.add(low, top);
				continue;
			}
			let place = hashes[i]! & mask;
			for (;;) {
				const l = cells[2 * place]!;
				const h = cells[2 * place + 1]!;
				if (l === low && h === top) break;
				if ((l | h) === 0) {
					cells[2 * place] = low;
					cells[2 * place + 1] = top;
					if (this.#numbers) this.#numbers[place] = this.size;
					if (2 * ++this.size > mask + 1) {
						this.#growOnce();
						cells = this.#cells;
						mask = (1 << this.#degree) - 1;
					}
					break;
				}
				place = (place + 1) & mask;
			}
		}
	}

	has(low: number, top: number): boolean {
		if (this.#near) this.#leaveNear();
		if ((low | top) === 0) return this.#hasZero;
		const place = this.#find(low, top, this.#hash(low, top));
		return (this.#cells[2 * place]! | this.#cells[2 * place + 1]!) !== 0;
	}

	/** The number of a key, or -1. */
	numberOf(low: number, top: number): number {
		if ((low | top) === 0) return this.#zeroNumber;
		const place = this.#find(low, top, this.#hash(low, top));
		return (this.#cells[2 * place]! | this.#cells[2 * place + 1]!) !== 0 ? this.#numbers![place]! : -1;
	}

	/** The number of a key, which is added if it is new. */
	number(low: number, top: number): number {
		return this.add(low, top) ? this.size - 1 : this.numberOf(low, top);
	}

	#growOnce(): void {
		this.#grow(this.#degree + (this.#degree >= FAST_GROWTH_DEGREE || this.#hashKind === "none" ? 1 : 2));
	}

	#grow(degree: number): void {
		const old = 1 << this.#degree;
		this.#degree = degree;
		const cells = new Int32Array(2 << degree);
		cells.set(this.#cells);
		this.#cells = cells;
		if (this.#numbers) this.#numbers = grown(this.#numbers, 1 << degree);
		// keys move to the right where they have to; those that had wrapped around to the start follow at the end
		for (let place = 0; place < old || (cells[2 * place]! | cells[2 * place + 1]!) !== 0; place++) {
			const low = cells[2 * place]!;
			const top = cells[2 * place + 1]!;
			if ((low | top) === 0) continue;
			const target = this.#find(low, top, this.#hash(low, top));
			if (target === place || (cells[2 * target]! | cells[2 * target + 1]!) !== 0) continue;
			cells[2 * target] = low;
			cells[2 * target + 1] = top;
			cells[2 * place] = 0;
			cells[2 * place + 1] = 0;
			if (this.#numbers) this.#numbers[target] = this.#numbers[place]!;
		}
	}

	/** Makes room before `count` keys are added, as Proton does when it reads a state. */
	reserve(count: number): void {
		if (this.#near) this.#leaveNear();
		const degree = degreeFor(count, this.#initial);
		if (degree > this.#degree) this.#grow(degree);
	}

	each(take: (low: number, top: number, number: number) => void): void {
		if (this.#near) this.#leaveNear();
		if (this.#hasZero) take(0, 0, this.#zeroNumber);
		const cells = this.#cells;
		const numbers = this.#numbers;
		for (let i = 0; i < cells.length; i += 2) {
			if ((cells[i]! | cells[i + 1]!) !== 0) take(cells[i]!, cells[i + 1]!, numbers ? numbers[i >> 1]! : -1);
		}
	}

	/** Adds the keys of another table. */
	addAll(other: WordTable): void {
		other.each((low, top) => this.add(low, top));
	}

	/** All keys as words, in order. */
	keys(): Int32Array {
		const words = new Int32Array(2 * this.size);
		let at = 0;
		this.each((low, top) => {
			words[at++] = low;
			words[at++] = top;
		});
		return words;
	}

	clone(): WordTable {
		if (this.#near) this.#leaveNear();
		const copy = new WordTable(this.#initial, this.#hashKind);
		copy.#degree = this.#degree;
		copy.#cells = this.#cells.slice();
		copy.#numbers = this.#numbers?.slice();
		copy.#zeroNumber = this.#zeroNumber;
		copy.#hasZero = this.#hasZero;
		copy.size = this.size;
		return copy;
	}

	/** Writes the number of keys and the keys, each with `width` bytes. */
	write(output: ByteWriter, width: number): void {
		output.varUInt(this.size);
		output.reserve(this.size * width);
		this.each((low, top) => writeWords(output, low, top, width));
	}

	/** Reads what {@link write} has written into an empty table. */
	read(input: ByteReader, width: number): this {
		const count = input.varUInt();
		input.need(count * width);
		this.reserve(count);
		for (let i = 0; i < count; i++) {
			const low = width === 1 ? input.u8() : width === 2 ? input.u16() : input.i32();
			this.add(low, width === 8 ? input.i32() : 0);
		}
		return this;
	}
}

export function writeWords(output: ByteWriter, low: number, top: number, width: number): void {
	if (width === 1) output.u8(low);
	else if (width === 2) output.u16(low);
	else output.i32(low);
	if (width === 8) output.i32(top);
}

/** Numbers with up to 64 bits as words: one for each row, or two if `wide`. */
export interface ColumnWords {
	readonly words: Int32Array;
	readonly wide: boolean;
}

export function columnWords(column: Column): ColumnWords {
	const { kind, data } = column as ColumnVector;
	const width = data.BYTES_PER_ELEMENT;
	if (width >= 4) return { words: new Int32Array(data.buffer, data.byteOffset, data.byteLength / 4), wide: width === 8 };
	const words = new Int32Array(data.length);
	const mask = width === 1 ? 0xff : 0xffff;
	if (kind === "u8" || kind === "u16") words.set(data as Uint8Array);
	else for (let i = 0; i < words.length; i++) words[i] = (data[i] as number) & mask;
	return { words, wide: false };
}

/** The low word of the hash of bytes `[start, end)`. */
export type BytesHash = (bytes: Uint8Array, start: number, end: number) => number;

/** The table of strings or of other values as bytes. */
export class BytesTable {
	readonly #initial: number;
	readonly #hash: BytesHash;
	#degree: number;
	/** The number of the key in each place, counted from 1. */
	#cells: Int32Array;
	#hashes = new Int32Array(8);
	#offsets = new Uint32Array(9);
	#bytes = new Uint8Array(64);
	/** For values with a fixed number of bytes, whose bytes are all 0 in the key that is kept apart. Otherwise that is the empty string. */
	readonly #width: number;
	#zeroNumber = -1;
	size = 0;

	constructor(degree = 8, hash: BytesHash = stringHash, width = 0) {
		this.#initial = degree;
		this.#degree = degree;
		this.#hash = hash;
		this.#width = width;
		this.#cells = new Int32Array(1 << degree);
	}

	#equal(number: number, bytes: Uint8Array, start: number, end: number): boolean {
		const from = this.#offsets[number]!;
		const size = this.#offsets[number + 1]! - from;
		if (size !== end - start) return false;
		const own = this.#bytes;
		for (let i = 0; i < size; i++) if (own[from + i] !== bytes[start + i]) return false;
		return true;
	}

	#isZero(bytes: Uint8Array, start: number, end: number): boolean {
		if (this.#width === 0) return start === end;
		for (let i = start; i < end; i++) if (bytes[i] !== 0) return false;
		return true;
	}

	#find(bytes: Uint8Array, start: number, end: number, hash: number): number {
		const cells = this.#cells;
		const hashes = this.#hashes;
		const mask = cells.length - 1;
		let place = hash & mask;
		for (;;) {
			const number = cells[place]! - 1;
			if (number < 0 || (hashes[number] === hash && this.#equal(number, bytes, start, end))) return place;
			place = (place + 1) & mask;
		}
	}

	#store(bytes: Uint8Array, start: number, end: number, hash: number): number {
		const number = this.size++;
		this.#hashes = grown(this.#hashes, this.size);
		this.#offsets = grown(this.#offsets, this.size + 1);
		const from = this.#offsets[number]!;
		const to = from + end - start;
		this.#bytes = grown(this.#bytes, to);
		const own = this.#bytes;
		if (end - start < 32) for (let i = start, j = from; i < end; i++, j++) own[j] = bytes[i]!;
		else own.set(bytes.subarray(start, end), from);
		this.#offsets[number + 1] = to;
		this.#hashes[number] = hash;
		return number;
	}

	/** Returns true if the key was not there. */
	add(bytes: Uint8Array, start = 0, end: number = bytes.length): boolean {
		const before = this.size;
		this.number(bytes, start, end);
		return this.size > before;
	}

	/** The number of a key, which is added if it is new. Keys are numbered as they come. */
	number(bytes: Uint8Array, start = 0, end: number = bytes.length): number {
		if (this.#isZero(bytes, start, end)) {
			if (this.#zeroNumber < 0) this.#zeroNumber = this.#store(bytes, start, end, 0);
			return this.#zeroNumber;
		}
		const hash = this.#hash(bytes, start, end) | 0;
		const place = this.#find(bytes, start, end, hash);
		const known = this.#cells[place]! - 1;
		if (known >= 0) return known;
		const number = this.#store(bytes, start, end, hash);
		this.#cells[place] = number + 1;
		if (this.size > 1 << (this.#degree - 1)) this.#grow(this.#degree + (this.#degree >= FAST_GROWTH_DEGREE ? 1 : 2));
		return number;
	}

	numberOf(bytes: Uint8Array, start = 0, end: number = bytes.length): number {
		if (this.#isZero(bytes, start, end)) return this.#zeroNumber;
		return this.#cells[this.#find(bytes, start, end, this.#hash(bytes, start, end) | 0)]! - 1;
	}

	#grow(degree: number): void {
		const old = 1 << this.#degree;
		this.#degree = degree;
		const cells = new Int32Array(1 << degree);
		cells.set(this.#cells);
		this.#cells = cells;
		const hashes = this.#hashes;
		const mask = cells.length - 1;
		for (let place = 0; place < old || cells[place] !== 0; place++) {
			const cell = cells[place]!;
			if (cell === 0) continue;
			let target = hashes[cell - 1]! & mask;
			while (cells[target] !== 0 && cells[target] !== cell) target = (target + 1) & mask;
			if (cells[target] === cell) continue;
			cells[target] = cell;
			cells[place] = 0;
		}
	}

	reserve(count: number): void {
		const degree = degreeFor(count, this.#initial);
		if (degree > this.#degree) this.#grow(degree);
	}

	/** The numbers of the keys in the order of the table. */
	order(): Int32Array {
		const order = new Int32Array(this.size);
		let at = 0;
		if (this.#zeroNumber >= 0) order[at++] = this.#zeroNumber;
		for (const cell of this.#cells) if (cell !== 0) order[at++] = cell - 1;
		return order;
	}

	/** The bytes of a key by its number. */
	key(number: number): Uint8Array {
		return this.#bytes.subarray(this.#offsets[number]!, this.#offsets[number + 1]!);
	}

	/** The keys in the order of the table, one after the other. */
	*keys(): Generator<Uint8Array, void> {
		for (const number of this.order()) yield this.key(number);
	}

	/** The bytes of all keys in the order of the table, and where each one begins. The last offset is the end. */
	joinedKeys(): { offsets: Uint32Array; bytes: Uint8Array } {
		const own = this.#bytes;
		const starts = this.#offsets;
		const offsets = new Uint32Array(this.size + 1);
		const bytes = new Uint8Array(starts[this.size]!);
		let to = 0;
		let row = 0;
		for (const number of this.order()) {
			const end = starts[number + 1]!;
			let from = starts[number]!;
			if (end - from < 32) while (from < end) bytes[to++] = own[from++]!;
			else {
				bytes.set(own.subarray(from, end), to);
				to += end - from;
			}
			offsets[++row] = to;
		}
		return { offsets, bytes };
	}

	addAll(other: BytesTable): void {
		for (const key of other.keys()) this.add(key);
	}

	clone(): BytesTable {
		const copy = new BytesTable(this.#initial, this.#hash, this.#width);
		copy.#degree = this.#degree;
		copy.#cells = this.#cells.slice();
		copy.#hashes = this.#hashes.slice();
		copy.#offsets = this.#offsets.slice();
		copy.#bytes = this.#bytes.slice();
		copy.#zeroNumber = this.#zeroNumber;
		copy.size = this.size;
		return copy;
	}

	/** Writes the keys as strings with their lengths. */
	writeStrings(output: ByteWriter): void {
		output.varUInt(this.size);
		for (const number of this.order()) {
			const key = this.key(number);
			output.varUInt(key.length);
			output.append(key);
		}
	}

	/** Reads what {@link writeStrings} has written. Proton does not make room first. */
	readStrings(input: ByteReader): this {
		const count = input.varUInt();
		for (let i = 0; i < count; i++) this.add(input.take(input.varUInt()));
		return this;
	}

	/** Writes keys that all have the same number of bytes. */
	write(output: ByteWriter): void {
		output.varUInt(this.size);
		for (const number of this.order()) output.append(this.key(number));
	}

	read(input: ByteReader): this {
		const count = input.varUInt();
		this.reserve(count);
		for (let i = 0; i < count; i++) this.add(input.take(this.#width));
		return this;
	}
}

/** Four bytes as a word. */
export const wordAt = (bytes: Uint8Array, at: number): number =>
	bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24);

/** `StringRefHash` with the instructions of SSE 4.2: CRC-32C over whole words, and the last word again where the length is odd. */
export const stringHash: BytesHash = (bytes, start, end) => {
	const size = end - start;
	if (size === 0) return 0;
	if (size < 8) return shortHash(bytes, start, size);
	let hash = -1;
	let at = start;
	do {
		hash = crc32cWords(hash, wordAt(bytes, at), wordAt(bytes, at + 4));
		at += 8;
	} while (at + 8 < end);
	return crc32cWords(hash, wordAt(bytes, end - 8), wordAt(bytes, end - 4));
};

/** CityHash64 of up to 7 bytes, its low word. */
function shortHash(bytes: Uint8Array, start: number, size: number): number {
	if (size >= 4) {
		const first = wordAt(bytes, start);
		const low = size + (first << 3);
		return hash128to64(low, (first >>> 29) + Number(low >>> 0 < size), wordAt(bytes, start + size - 4), 0);
	}
	const y = bytes[start]! + (bytes[start + (size >> 1)]! << 8);
	const z = size + (bytes[start + size - 1]! << 2);
	let mixed = (BigInt(y) * 0x9ae16a3b2f90404fn) ^ (BigInt(z) * 0xc949d7c7509e6557n);
	mixed = BigInt.asUintN(64, mixed);
	return Number(BigInt.asIntN(32, (mixed ^ (mixed >> 47n)) * 0x9ae16a3b2f90404fn));
}

/** `DefaultHash` of numbers with 128 and 256 bits and of UUIDs. */
export function wideHash(width: 16 | 32, signed: boolean): BytesHash {
	if (width === 16 && signed) {
		return (bytes, start) =>
			intHash64Words(wordAt(bytes, start) ^ wordAt(bytes, start + 8), wordAt(bytes, start + 4) ^ wordAt(bytes, start + 12));
	}
	const half = (bytes: Uint8Array, start: number) =>
		hash128to64(wordAt(bytes, start), wordAt(bytes, start + 4), wordAt(bytes, start + 8), wordAt(bytes, start + 12));
	if (width === 16) return half;
	if (signed) {
		// Proton means to take in all four words, but shifts the last one out
		return (bytes, start) =>
			intHash64Words(
				wordAt(bytes, start) ^ wordAt(bytes, start + 8) ^ wordAt(bytes, start + 16),
				wordAt(bytes, start + 4) ^ wordAt(bytes, start + 12) ^ wordAt(bytes, start + 20),
			);
	}
	return (bytes, start) => {
		const low = half(bytes, start);
		const top = high;
		const next = half(bytes, start + 16);
		return hash128to64(low, top, next, high);
	};
}
