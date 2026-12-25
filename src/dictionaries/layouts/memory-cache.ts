import { type Column, ColumnArray, ColumnNullable, ColumnString } from "../../columns/index.ts";
import { intHash64Words } from "../../common/hash/index.ts";
import { bytesHash } from "../../processors/hash-table/hashes.ts";
import { numberWords, serializeKeys } from "../../processors/hash-table/packing.ts";
import { arraySize, PoolSize, valueSize } from "../memory.ts";
import { randomBetween } from "../pauses.ts";
import { RowStore } from "../row-store.ts";
import type { DictionaryStructure } from "../structure.ts";
import { type CacheLifetime, type CacheStore, KeyState, type Lookup } from "./cache-store.ts";
import type { FetchedRows } from "./fetching.ts";

/** How many cells a key can be in, beginning with the one that its hash says. */
const NEIGHBOURS = 10;

/** Bytes of a value that can be null. */
const NULLABLE_BYTES = 56;

/** Row of keys that the source does not have. */
const MISSING = -1;

/** Rows that nobody uses any more can stay until there are so many. */
const MOST_UNUSED = 4096;

/** The keys in the cells, and those of a block next to them. */
interface CellKeys {
	/** Bytes of a cell with all that is in it. */
	readonly cellBytes: number;
	/** Takes the keys that the other functions are about. */
	take(keys: readonly Column[]): void;
	hash(row: number): number;
	isIn(cell: number, row: number): boolean;
	put(cell: number, row: number): void;
}

class NumberCells implements CellKeys {
	readonly cellBytes = 32;
	readonly #cells: Int32Array;
	#words: Int32Array = new Int32Array(0);

	constructor(count: number) {
		this.#cells = new Int32Array(2 * count);
	}

	take([key]: readonly Column[]): void {
		this.#words = numberWords(key!);
	}

	hash(row: number): number {
		return intHash64Words(this.#words[2 * row]!, this.#words[2 * row + 1]!);
	}

	isIn(cell: number, row: number): boolean {
		return this.#cells[2 * cell] === this.#words[2 * row] && this.#cells[2 * cell + 1] === this.#words[2 * row + 1];
	}

	put(cell: number, row: number): void {
		this.#cells[2 * cell] = this.#words[2 * row]!;
		this.#cells[2 * cell + 1] = this.#words[2 * row + 1]!;
	}
}

class BytesCells implements CellKeys {
	readonly cellBytes = 40;
	readonly #cells: (Uint8Array | undefined)[];
	readonly #pool: PoolSize;
	#keys = new ColumnString(new Uint32Array(1), new Uint8Array(0));

	constructor(count: number, pool: PoolSize) {
		this.#cells = new Array(count).fill(undefined);
		this.#pool = pool;
	}

	take(keys: readonly Column[]): void {
		this.#keys = serializeKeys(keys, keys[0]!.size);
	}

	hash(row: number): number {
		const { chars, offsets } = this.#keys;
		return bytesHash(chars, offsets[row]!, offsets[row + 1]!);
	}

	isIn(cell: number, row: number): boolean {
		const { chars, offsets } = this.#keys;
		const start = offsets[row]!;
		const known = this.#cells[cell]!;
		if (known.length !== offsets[row + 1]! - start) return false;
		for (let i = 0; i < known.length; i++) if (known[i] !== chars[start + i]) return false;
		return true;
	}

	put(cell: number, row: number): void {
		const { chars, offsets } = this.#keys;
		const old = this.#cells[cell];
		if (old) this.#pool.remove(old.length);
		const key = chars.slice(offsets[row]!, offsets[row + 1]!);
		this.#cells[cell] = key;
		this.#pool.add(key.length);
	}
}

/** A fixed number of cells with a row in each. If there is no free one for a key, the one that expires first is taken. */
export class MemoryCache implements CacheStore {
	readonly typeName = "Cache";
	readonly #structure: DictionaryStructure;
	readonly #size: number;
	readonly #lifetime: CacheLifetime;
	readonly #mask: number;
	readonly #keys: CellKeys;
	/** Seconds since 1970 until which a cell is good, or 0 for those that are free. */
	readonly #deadlines: Float64Array;
	readonly #rows: Int32Array;
	/** The keys and the attributes. */
	readonly #store = new RowStore();
	/** Cells whose key has a row. */
	#rowCount = 0;
	readonly #pool = new PoolSize();
	/** Places of the attributes that are strings, and by cell the length of each of them. */
	readonly #textAttributes: readonly number[];
	readonly #lengths: Uint32Array;
	size = 0;

	constructor(structure: DictionaryStructure, size: number, lifetime: CacheLifetime) {
		this.#structure = structure;
		this.#size = 2 ** Math.ceil(Math.log2(size));
		this.#lifetime = lifetime;
		const count = Math.max(this.#size, 16);
		this.#mask = count - 1;
		this.#keys = structure.id ? new NumberCells(count) : new BytesCells(count, this.#pool);
		this.#deadlines = new Float64Array(count);
		this.#rows = new Int32Array(count);
		this.#textAttributes = structure.attributes.flatMap(({ nullValue }, i) => (nullValue instanceof ColumnString ? [i] : []));
		this.#lengths = new Uint32Array(count * this.#textAttributes.length);
	}

	get loadFactor(): number {
		return this.size / this.#size;
	}

	get bytesAllocated(): number {
		const { size } = this;
		// Lists of values that are more than plain numbers double each time.
		const doubled = size === 0 ? 0 : 2 ** Math.ceil(Math.log2(size));
		let bytes = this.#pool.bytes + this.#keys.cellBytes * this.#size;
		for (const { nullValue } of this.#structure.attributes) {
			if (nullValue instanceof ColumnNullable) bytes += doubled * NULLABLE_BYTES;
			else if (nullValue instanceof ColumnArray) bytes += doubled * valueSize(nullValue);
			else bytes += arraySize(valueSize(nullValue), size).capacity * valueSize(nullValue);
		}
		return bytes;
	}

	find(keys: readonly Column[], now: number): Lookup {
		const count = keys[0]!.size;
		const states = new Uint8Array(count);
		const places = new Int32Array(count).fill(-1);
		const rows = new Int32Array(count);
		let found = 0;
		this.#keys.take(keys);
		for (let i = 0; i < count; i++) {
			const cell = this.#cellOf(i);
			if (cell < 0) continue;
			const deadline = this.#deadlines[cell]!;
			if (now > deadline + this.#lifetime.strictMax) continue;
			states[i] = now > deadline ? KeyState.expired : KeyState.found;
			const row = this.#rows[cell]!;
			if (row === MISSING) continue;
			places[i] = found;
			rows[found++] = row;
		}
		const keyCount = keys.length;
		const column = found === 0 ? undefined : this.#store.pick(rows.subarray(0, found));
		return {
			states,
			places,
			rows: found,
			column: (attribute) => column?.(keyCount + attribute) ?? this.#structure.attributes[attribute]!.type.createColumn(),
		};
	}

	#cellOf(row: number): number {
		const start = this.#keys.hash(row);
		for (let i = 0; i < NEIGHBOURS; i++) {
			const cell = (start + i) & this.#mask;
			if (this.#deadlines[cell] === 0) return -1;
			if (this.#keys.isIn(cell, row)) return cell;
		}
		return -1;
	}

	#cellToFill(row: number): number {
		const start = this.#keys.hash(row);
		let oldest = start & this.#mask;
		for (let i = 0; i < NEIGHBOURS; i++) {
			const cell = (start + i) & this.#mask;
			if (this.#deadlines[cell] === 0 || this.#keys.isIn(cell, row)) return cell;
			if (this.#deadlines[cell]! < this.#deadlines[oldest]!) oldest = cell;
		}
		return oldest;
	}

	add({ keys, columns, rows }: FetchedRows, missing: readonly Column[], now: number): void {
		const first = this.#store.append([...keys, ...columns], rows);
		const offsets = this.#textAttributes.map((attribute) => (columns[attribute] as ColumnString).offsets);
		this.#keys.take(keys);
		for (let row = 0; row < rows; row++) this.#fill(row, first + row, now, offsets);
		this.#keys.take(missing);
		for (let row = 0; row < missing[0]!.size; row++) this.#fill(row, MISSING, now, []);
		if (this.#store.size > 2 * this.#rowCount + MOST_UNUSED) this.#forgetUnused();
	}

	/** Puts a key and the number of its row in a cell. `offsets` are those of its strings. */
	#fill(key: number, row: number, now: number, offsets: readonly Uint32Array[]): void {
		const cell = this.#cellToFill(key);
		const isNew = this.#deadlines[cell] === 0;
		const hadRow = !isNew && this.#rows[cell] !== MISSING;
		if (isNew) this.size++;
		if (isNew || !this.#keys.isIn(cell, key)) this.#keys.put(cell, key);
		this.#countTexts(cell, key, offsets, hadRow);
		this.#rowCount += Number(row !== MISSING) - Number(hadRow);
		this.#rows[cell] = row;
		this.#deadlines[cell] = this.#deadline(now);
	}

	#countTexts(cell: number, key: number, offsets: readonly Uint32Array[], hadRow: boolean): void {
		const count = this.#textAttributes.length;
		for (let i = 0; i < count; i++) {
			const at = cell * count + i;
			const length = offsets[i] && offsets[i]![key + 1]! - offsets[i]![key]!;
			if (length !== undefined) this.#pool.add(length);
			if (hadRow) this.#pool.remove(this.#lengths[at]!);
			if (length !== undefined) this.#lengths[at] = length;
		}
	}

	#deadline(now: number): number {
		const { min, max } = this.#lifetime;
		return min === 0 && max === 0 ? Number.POSITIVE_INFINITY : now + randomBetween(min, max);
	}

	/** The cells that have a row, in order. */
	#cellsWithRows(): Int32Array {
		const cells = new Int32Array(this.#rowCount);
		let count = 0;
		for (let cell = 0; cell < this.#deadlines.length; cell++) {
			if (this.#deadlines[cell] !== 0 && this.#rows[cell] !== MISSING) cells[count++] = cell;
		}
		return cells;
	}

	#forgetUnused(): void {
		const cells = this.#cellsWithRows();
		this.#store.keepOnly(cells.map((cell) => this.#rows[cell]!));
		for (let i = 0; i < cells.length; i++) this.#rows[cells[i]!] = i;
	}

	keys(): readonly Column[] {
		const { keyHeader } = this.#structure;
		const rows = this.#cellsWithRows().map((cell) => this.#rows[cell]!);
		if (rows.length === 0) return keyHeader.map(({ type }) => type.createColumn());
		const column = this.#store.pick(rows);
		return keyHeader.map((_, i) => column(i));
	}

	close(): void {}
}
