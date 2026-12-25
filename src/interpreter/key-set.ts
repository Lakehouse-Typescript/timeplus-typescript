import {
	type Column,
	ColumnFixedString,
	ColumnNullable,
	ColumnString,
	ColumnVector,
	ColumnWide,
	JsonObjectValue,
	type Value,
	VariantValue,
} from "../columns/index.ts";
import { NumberMap } from "../processors/hash-table/maps.ts";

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

/** Up to this number of bits for each key, or this number for all, a set of numbers keeps one bit for each number of its range. */
const BITS_PER_KEY = 64;
const FEW_BITS = 1 << 16;

/** Keys of one or two words. */
class NumberKeySet implements KeySet {
	readonly #width: 1 | 2;
	readonly #map = new NumberMap();
	/** Room for the numbers of keys. */
	#groups = new Uint32Array(0);
	/** One bit for each number from `#least` on, if all keys are below 2^32 and close to each other. False if they are not. */
	#bits: Uint32Array | false | undefined;
	#least = 0;

	constructor(width: 1 | 2) {
		this.#width = width;
	}

	get size(): number {
		return this.#map.size;
	}

	get byteSize(): number {
		return this.#map.byteSize;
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
		this.#bits = undefined;
		if (skip) {
			for (let row = 0; row < rows; row++) {
				if (skip[row] !== 0) continue;
				const next = this.size;
				if (this.#map.add(words[2 * row]!, words[2 * row + 1]!, next) === next && added) added[row] = 1;
			}
			return;
		}
		const fresh = new Uint32Array(rows);
		const count = this.#map.addAll(words, rows, this.#room(rows), this.size, fresh);
		if (added) for (let i = 0; i < count; i++) added[fresh[i]!] = 1;
	}

	#makeBits(): Uint32Array | false {
		let least = 0xffffffff;
		let greatest = 0;
		let isWide = false;
		this.#map.forEachKey((low, high) => {
			if (high !== 0) isWide = true;
			least = Math.min(least, low >>> 0);
			greatest = Math.max(greatest, low >>> 0);
		});
		const count = greatest - least + 1;
		if (isWide || count > Math.max(FEW_BITS, BITS_PER_KEY * this.size)) return false;
		const bits = new Uint32Array(Math.ceil(count / 32));
		this.#map.forEachKey((low) => {
			const bit = (low >>> 0) - least;
			bits[bit >>> 5]! |= 1 << bit;
		});
		this.#least = least;
		return bits;
	}

	find(columns: readonly Column[], rows: number, found: Uint8Array): void {
		const words = this.#pack(columns, rows);
		if (this.size === 0) {
			found.fill(0, 0, rows);
			return;
		}
		const bits = (this.#bits ??= this.#makeBits());
		if (bits) {
			const least = this.#least | 0;
			for (let row = 0; row < rows; row++) {
				const bit = (words[2 * row]! - least) >>> 0;
				const place = bit >>> 5;
				found[row] = words[2 * row + 1] === 0 && place < bits.length ? (bits[place]! >>> bit) & 1 : 0;
			}
			return;
		}
		const groups = this.#room(rows);
		this.#map.findAll(words, rows, groups);
		for (let row = 0; row < rows; row++) found[row] = groups[row] === 0xffffffff ? 0 : 1;
	}
}

const float = new Float64Array(1);
const floatWords = new Uint32Array(float.buffer);

/** Text that is the same just for the same values of one type. */
function valueText(value: Value): string {
	if (value === null) return "N";
	switch (typeof value) {
		case "string":
			return `${value.length}:${value}`;
		case "number":
			if (Number.isInteger(value) && !Object.is(value, -0)) return `${value};`;
			float[0] = value;
			return `f${floatWords[0]},${floatWords[1]};`;
		case "bigint":
		case "boolean":
			return `${value};`;
	}
	if (Array.isArray(value)) return `[${value.map(valueText).join("")}]`;
	if (value instanceof VariantValue) return `v${valueText(value.type)}${valueText(value.value)}`;
	if (value instanceof JsonObjectValue) return `{${[...value.paths].map(([path, inner]) => valueText(path) + valueText(inner)).join("")}}`;
	return "?";
}

/** Keys as text, for strings and for everything of varying length. */
class TextKeySet implements KeySet {
	readonly #keys = new Set<string>();
	byteSize = 0;

	get size(): number {
		return this.#keys.size;
	}

	#reader(columns: readonly Column[]): (row: number) => string {
		const [first] = columns;
		if (columns.length === 1 && first instanceof ColumnString) return (row) => first.get(row);
		return (row) => {
			let text = "";
			for (const column of columns) text += valueText(column.get(row));
			return text;
		};
	}

	insert(columns: readonly Column[], rows: number, skip?: Uint8Array, added?: Uint8Array): void {
		const read = this.#reader(columns);
		for (let row = 0; row < rows; row++) {
			if (skip && skip[row] !== 0) continue;
			const key = read(row);
			if (this.#keys.has(key)) continue;
			this.#keys.add(key);
			this.byteSize += key.length + 32;
			if (added) added[row] = 1;
		}
	}

	find(columns: readonly Column[], rows: number, found: Uint8Array): void {
		const read = this.#reader(columns);
		for (let row = 0; row < rows; row++) found[row] = this.#keys.has(read(row)) ? 1 : 0;
	}
}

/** A set for keys with columns like the given ones. */
export function createKeySet(columns: readonly Column[]): KeySet {
	let width = 0;
	for (const column of columns) {
		const words = wordsOf(column);
		if (words === 0) return new TextKeySet();
		width += words;
	}
	if (width === 1 || width === 2) return new NumberKeySet(width);
	return width > 0 && width <= 16 ? new FixedKeySet(width) : new TextKeySet();
}
