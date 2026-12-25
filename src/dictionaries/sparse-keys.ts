import type { Column } from "../columns/index.ts";
import { crc32cWords, intHash64Words } from "../common/hash/index.ts";
import { bytesHash } from "../processors/hash-table/hashes.ts";
import { numberWords, serializeKeys } from "../processors/hash-table/packing.ts";
import type { KeyTable } from "./key-index.ts";

/** The number of cells of a new table, and the least that one can have. */
const FIRST_CAPACITY = 32;
const LEAST_CAPACITY = 4;

/** The cells of the hash table that sparse dictionaries have for long values. Only where keys lie is of interest here. */
class SparseCells {
	readonly #maxLoad: number;
	/** By cell the number of the key plus one, or 0. */
	#cells = new Int32Array(FIRST_CAPACITY);
	/** Hash by position in the table. */
	#hashes = new Int32Array(FIRST_CAPACITY);
	size = 0;

	constructor(maxLoad: number) {
		this.#maxLoad = maxLoad;
	}

	get capacity(): number {
		return this.#cells.length;
	}

	#capacityFor(count: number, least: number): number {
		let capacity = LEAST_CAPACITY;
		while (capacity < least || count >= Math.floor(capacity * this.#maxLoad)) capacity *= 2;
		return capacity;
	}

	#put(hash: number, cell: number): void {
		const mask = this.#cells.length - 1;
		let place = hash & mask;
		for (let step = 1; this.#cells[place] !== 0; step++) place = (place + step) & mask;
		this.#cells[place] = cell;
		this.#hashes[place] = hash;
	}

	reserve(count: number): void {
		if (count <= this.size) return;
		const capacity = this.#capacityFor(count, 0);
		if (capacity <= this.capacity) return;
		const [cells, hashes] = [this.#cells, this.#hashes];
		this.#cells = new Int32Array(capacity);
		this.#hashes = new Int32Array(capacity);
		for (let i = 0; i < cells.length; i++) if (cells[i] !== 0) this.#put(hashes[i]!, cells[i]!);
	}

	/** The key must be new. */
	add(hash: number, number: number): void {
		this.reserve(this.size + 1);
		this.#put(hash, number + 1);
		this.size++;
	}

	order(out: Uint32Array, at: number): number {
		for (const cell of this.#cells) if (cell !== 0) out[at++] = cell - 1;
		return at;
	}
}

/** Works out the order in which sparse dictionaries have their keys. */
export class SparseKeys implements KeyTable {
	readonly #isSimple: boolean;
	readonly #tables: readonly SparseCells[];
	size = 0;

	constructor(isSimple: boolean, maxLoad: number, shards: number) {
		this.#isSimple = isSimple;
		this.#tables = Array.from({ length: shards }, () => new SparseCells(maxLoad));
	}

	get capacity(): number {
		return this.#tables.reduce((sum, table) => sum + table.capacity, 0);
	}

	reserve(count: number): void {
		if (this.#tables.length === 1) this.#tables[0]!.reserve(count);
	}

	/** All keys must be new. */
	add(keys: readonly Column[], rows: number): Int32Array {
		const tables = this.#tables;
		if (this.#isSimple) {
			const words = numberWords(keys[0]!);
			for (let row = 0; row < rows; row++) {
				const low = words[2 * row]!;
				const high = words[2 * row + 1]!;
				const shard = tables.length === 1 ? 0 : (crc32cWords(-1, low, high) >>> 0) % tables.length;
				tables[shard]!.add(intHash64Words(low, high), this.size++);
			}
		} else {
			const { chars, offsets } = serializeKeys(keys, rows);
			for (let row = 0; row < rows; row++) {
				const hash = bytesHash(chars, offsets[row]!, offsets[row + 1]!);
				tables[(hash >>> 0) % tables.length]!.add(hash, this.size++);
			}
		}
		return Int32Array.from({ length: rows }, (_, row) => row);
	}

	order(): Uint32Array {
		const numbers = new Uint32Array(this.size);
		let at = 0;
		for (const table of this.#tables) at = table.order(numbers, at);
		return numbers;
	}
}
