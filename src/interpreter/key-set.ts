import { type Column, ColumnFixedString, ColumnNullable, ColumnVector, ColumnWide } from "../columns/index.ts";
import { NearSet } from "../common/near-numbers.ts";
import { distinctTable } from "../processors/hash-table/choose.ts";
import { type KeyTable, NO_GROUP } from "../processors/hash-table/key-table.ts";
import { NumberMap } from "../processors/hash-table/maps.ts";
import type { DataType } from "../types/index.ts";

/** Different keys, each with one value per column. Values are the same if their bytes are, so `nan` is in a set that has it. */
export interface KeySet {
	readonly size: number;
	readonly byteSize: number;
	/** Adds the rows that `skip` does not mark. `added[row]` becomes 1 for rows with a key that was not there. */
	insert(columns: readonly Column[], rows: number, skip?: Uint8Array, added?: Uint8Array): void;
	/** Sets `found[row]` to 1 for rows with a key that is there, and to 0 for others. */
	find(columns: readonly Column[], rows: number, found: Uint8Array): void;
}

/** How many 32-bit words the values of a column take, or 0 if it has none of a fixed width. */
function wordsOf(column: Column): number {
	if (column instanceof ColumnVector) return column.kind === "u64" || column.kind === "i64" || column.kind === "f64" ? 2 : 1;
	if (column instanceof ColumnWide) return column.kind === "u128" || column.kind === "i128" ? 4 : 8;
	if (column instanceof ColumnFixedString) return Math.ceil(column.width / 4);
	if (column instanceof ColumnNullable) {
		const words = wordsOf(column.nested);
		return words && words + 1;
	}
	return 0;
}

function toWords(data: ArrayBufferView): Int32Array {
	if (data.byteOffset % 4 === 0) return new Int32Array(data.buffer, data.byteOffset, data.byteLength >> 2);
	const copy = new Uint8Array(data.byteLength);
	copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
	return new Int32Array(copy.buffer);
}

/** Copies the values of a column into rows of `width` words, starting at word `at` of each row. */
function pack(column: Column, target: Int32Array, width: number, at: number, rows: number): void {
	if (column instanceof ColumnNullable) {
		const words = wordsOf(column.nested);
		pack(column.nested, target, width, at + 1, rows);
		for (let row = 0; row < rows; row++) {
			if (!column.isNullAt(row)) continue;
			target[row * width + at] = 1;
			target.fill(0, row * width + at + 1, row * width + at + 1 + words);
		}
		return;
	}
	const words = wordsOf(column);
	if (column instanceof ColumnFixedString) {
		const { chars, width: bytes } = column;
		const view = new Uint8Array(target.buffer);
		for (let row = 0; row < rows; row++) view.set(chars.subarray(row * bytes, (row + 1) * bytes), (row * width + at) * 4);
		return;
	}
	const { data } = column as ColumnVector | ColumnWide;
	if (words === 1 && !(data instanceof Float32Array)) {
		const numbers = data as Int32Array;
		for (let row = 0, to = at; row < rows; row++, to += width) target[to] = numbers[row]!;
		return;
	}
	const source = toWords(data);
	if (words === 1) for (let row = 0, to = at; row < rows; row++, to += width) target[to] = source[row]!;
	else for (let row = 0; row < rows; row++) for (let i = 0; i < words; i++) target[row * width + at + i] = source[row * words + i]!;
}

/** Keys of three words and more, all of the same width, in one table of words with open addressing. */
class FixedKeySet implements KeySet {
	size = 0;
	readonly #width: number;
	#keys: Int32Array;
	/** Number of a key plus one, or 0 for an empty place. */
	#places = new Int32Array(256);

	constructor(width: number) {
		this.#width = width;
		this.#keys = new Int32Array(128 * width);
	}

	get byteSize(): number {
		return this.#keys.byteLength + this.#places.byteLength;
	}

	#pack(columns: readonly Column[], rows: number): Int32Array {
		const packed = new Int32Array(rows * this.#width);
		let at = 0;
		for (const column of columns) {
			pack(column, packed, this.#width, at, rows);
			at += wordsOf(column);
		}
		return packed;
	}

	#hash(words: Int32Array, at: number): number {
		let hash = 0;
		for (let i = 0; i < this.#width; i++) hash = Math.imul((hash << 15) ^ (hash >>> 17) ^ words[at + i]!, 0x9e3779b1);
		return hash ^ (hash >>> 15);
	}

	/** Position of the place of a key: the one that has it, or an empty one. */
	#seek(words: Int32Array, at: number): number {
		const mask = this.#places.length - 1;
		let place = this.#hash(words, at) & mask;
		search: for (; ; place = (place + 1) & mask) {
			const key = this.#places[place]!;
			if (key === 0) return place;
			const from = (key - 1) * this.#width;
			for (let i = 0; i < this.#width; i++) if (this.#keys[from + i] !== words[at + i]) continue search;
			return place;
		}
	}

	#grow(): void {
		const keys = new Int32Array(this.#keys.length * 2);
		keys.set(this.#keys);
		this.#keys = keys;
		this.#places = new Int32Array(this.#places.length * 2);
		for (let key = 0; key < this.size; key++) this.#places[this.#seek(keys, key * this.#width)] = key + 1;
	}

	insert(columns: readonly Column[], rows: number, skip?: Uint8Array, added?: Uint8Array): void {
		const width = this.#width;
		const words = this.#pack(columns, rows);
		for (let row = 0; row < rows; row++) {
			if (skip && skip[row] !== 0) continue;
			const place = this.#seek(words, row * width);
			if (this.#places[place] !== 0) continue;
			for (let i = 0; i < width; i++) this.#keys[this.size * width + i] = words[row * width + i]!;
			this.#places[place] = ++this.size;
			if (added) added[row] = 1;
			if (this.size * width === this.#keys.length) this.#grow();
		}
	}

	find(columns: readonly Column[], rows: number, found: Uint8Array): void {
		const width = this.#width;
		const words = this.#pack(columns, rows);
		const places = this.#places;
		for (let row = 0; row < rows; row++) found[row] = places[this.#seek(words, row * width)] === 0 ? 0 : 1;
	}
}

/** Keys of one or two words. */
class NumberKeySet implements KeySet {
	readonly #width: 1 | 2;
	/** Has all keys as long as they are close to each other. After that it can be a copy of the map, to look keys up. */
	#near: NearSet | undefined = new NearSet();
	#map: NumberMap | undefined;
	size = 0;
	/** Room for the numbers of keys. */
	#groups = new Uint32Array(0);
	/** Keys came since the map was copied. */
	#isChanged = false;

	constructor(width: 1 | 2) {
		this.#width = width;
	}

	get byteSize(): number {
		return (this.#near?.byteSize ?? 0) + (this.#map?.byteSize ?? 0);
	}

	#pack(columns: readonly Column[], rows: number): Int32Array {
		const [first] = columns;
		if (this.#width === 2 && columns.length === 1 && first instanceof ColumnVector) return toWords(first.data);
		const packed = new Int32Array(rows * 2);
		let at = 0;
		for (const column of columns) {
			pack(column, packed, 2, at, rows);
			at += wordsOf(column);
		}
		return packed;
	}

	#room(rows: number): Uint32Array {
		if (this.#groups.length < rows) this.#groups = new Uint32Array(rows);
		return this.#groups;
	}

	insert(columns: readonly Column[], rows: number, skip?: Uint8Array, added?: Uint8Array): void {
		const words = this.#pack(columns, rows);
		if (!this.#map) {
			const count = this.#near!.addAll(words, rows, this.size, skip, added);
			if (count >= 0) {
				this.size += count;
				return;
			}
			this.#map = new NumberMap();
			const map = this.#map;
			this.#near!.each((key) => map.add(key, 0, map.size));
		}
		const map = this.#map;
		this.#isChanged = true;
		if (skip) {
			for (let row = 0; row < rows; row++) {
				if (skip[row] !== 0) continue;
				const next = map.size;
				if (map.add(words[2 * row]!, words[2 * row + 1]!, next) === next && added) added[row] = 1;
			}
		} else {
			const fresh = new Uint32Array(rows);
			const count = map.addAll(words, rows, this.#room(rows), map.size, fresh);
			if (added) for (let i = 0; i < count; i++) added[fresh[i]!] = 1;
		}
		this.size = map.size;
	}

	find(columns: readonly Column[], rows: number, found: Uint8Array): void {
		const words = this.#pack(columns, rows);
		if (this.#isChanged) {
			this.#near = NearSet.of(this.#map!.entries().words, this.size);
			this.#isChanged = false;
		}
		if (this.#near) {
			this.#near.findAll(words, rows, found);
			return;
		}
		const groups = this.#room(rows);
		this.#map!.findAll(words, rows, groups);
		for (let row = 0; row < rows; row++) found[row] = groups[row] === 0xffffffff ? 0 : 1;
	}
}

/** Strings, and everything of varying length. */
class BytesKeySet implements KeySet {
	readonly #table: KeyTable;
	#groups = new Uint32Array(0);

	constructor(table: KeyTable) {
		this.#table = table;
	}

	get size(): number {
		return this.#table.size;
	}

	get byteSize(): number {
		return this.#table.byteSize;
	}

	insert(columns: readonly Column[], rows: number, skip?: Uint8Array, added?: Uint8Array): void {
		if (this.#groups.length < rows) this.#groups = new Uint32Array(rows);
		const count = this.#table.insert(columns, rows, this.#groups, skip);
		if (added) for (const row of this.#table.fresh.subarray(0, count)) added[row] = 1;
	}

	find(columns: readonly Column[], rows: number, found: Uint8Array): void {
		if (this.#groups.length < rows) this.#groups = new Uint32Array(rows);
		const groups = this.#groups;
		this.#table.find(columns, rows, groups);
		for (let row = 0; row < rows; row++) found[row] = groups[row] === NO_GROUP ? 0 : 1;
	}
}

/** A set for keys with columns like the given ones. */
export function createKeySet(columns: readonly Column[], types?: readonly DataType[]): KeySet {
	const words = columns.map(wordsOf);
	const width = words.includes(0) ? 0 : words.reduce((sum, count) => sum + count, 0);
	if (width === 1 || width === 2) return new NumberKeySet(width);
	if (width > 0 && width <= 16) return new FixedKeySet(width);
	return new BytesKeySet(distinctTable(columns, types));
}
