import { type Column, StringBuilder } from "../columns/index.ts";
import { crc32cWords } from "../common/hash/index.ts";
import { bytesHash } from "../processors/hash-table/hashes.ts";
import { BytesMap, type Growth, NumberMap } from "../processors/hash-table/maps.ts";
import { numberWords, serializeKeys } from "../processors/hash-table/packing.ts";

/** Gives each key a number, beginning with 0, in the order in which keys are added. */
export interface KeyTable {
	readonly size: number;
	/** Number of cells. */
	readonly capacity: number;
	/** Adds the keys of some rows. Returns those of the rows whose key is new. */
	add(keys: readonly Column[], rows: number): Int32Array;
	reserve(count: number): void;
	/** The numbers in the order in which their keys lie in memory. */
	order(): Uint32Array;
}

export interface KeyIndex extends KeyTable {
	/** The numbers of keys, or -1 for keys that are not known. */
	find(keys: readonly Column[], rows: number): Int32Array;
	/** Keys can be spread over several tables: the number of keys in each, and the table of each key. */
	readonly tableSizes: readonly number[];
	tablesOfKeys(): Uint8Array;
}

abstract class TableIndex<Table extends NumberMap | BytesMap> implements KeyIndex {
	/** Keys are spread over all of them. */
	protected abstract readonly tables: readonly Table[];
	size = 0;

	get capacity(): number {
		return this.tables.reduce((sum, table) => sum + table.capacity, 0);
	}

	reserve(count: number): void {
		if (this.tables.length === 1) this.tables[0]!.reserve(count);
	}

	order(): Uint32Array {
		const numbers = new Uint32Array(this.size);
		let at = 0;
		for (const table of this.tables) at = table.order(numbers, at);
		return numbers;
	}

	get tableSizes(): readonly number[] {
		return this.tables.map((table) => table.size);
	}

	tablesOfKeys(): Uint8Array {
		const result = new Uint8Array(this.size);
		if (this.tables.length === 1) return result;
		const numbers = new Uint32Array(this.size);
		for (const [i, table] of this.tables.entries()) {
			const count = table.order(numbers, 0);
			for (let j = 0; j < count; j++) result[numbers[j]!] = i;
		}
		return result;
	}

	abstract add(keys: readonly Column[], rows: number): Int32Array;
	abstract find(keys: readonly Column[], rows: number): Int32Array;
}

/** Keys that are one number of 64 bits. */
class NumberIndex extends TableIndex<NumberMap> {
	protected readonly tables: readonly NumberMap[];

	constructor(growth: Growth, shards: number) {
		super();
		this.tables = Array.from({ length: shards }, () => new NumberMap(growth, true));
	}

	#tableOf(low: number, high: number): NumberMap {
		const { tables } = this;
		return tables.length === 1 ? tables[0]! : tables[(crc32cWords(-1, low, high) >>> 0) % tables.length]!;
	}

	add([key]: readonly Column[], rows: number): Int32Array {
		const words = numberWords(key!);
		const added = new Int32Array(rows);
		let count = 0;
		for (let row = 0; row < rows; row++) {
			const low = words[2 * row]!;
			const high = words[2 * row + 1]!;
			if (this.#tableOf(low, high).add(low, high, this.size) !== this.size) continue;
			this.size++;
			added[count++] = row;
		}
		return added.subarray(0, count);
	}

	find([key]: readonly Column[], rows: number): Int32Array {
		const words = numberWords(key!);
		const numbers = new Int32Array(rows);
		for (let row = 0; row < rows; row++) {
			const low = words[2 * row]!;
			const high = words[2 * row + 1]!;
			numbers[row] = this.#tableOf(low, high).find(low, high);
		}
		return numbers;
	}
}

/** Keys of any other kind, written as bytes. */
class BytesIndex extends TableIndex<BytesMap> {
	protected readonly tables: readonly BytesMap[];
	readonly #keys = new StringBuilder();

	constructor(growth: Growth, shards: number) {
		super();
		this.tables = Array.from({ length: shards }, () => new BytesMap(this.#keys, growth));
	}

	#tableOf(bytes: Uint8Array, start: number, end: number): BytesMap {
		const { tables } = this;
		return tables.length === 1 ? tables[0]! : tables[(bytesHash(bytes, start, end) >>> 0) % tables.length]!;
	}

	add(keys: readonly Column[], rows: number): Int32Array {
		const { chars, offsets } = serializeKeys(keys, rows);
		const added = new Int32Array(rows);
		let count = 0;
		for (let row = 0; row < rows; row++) {
			const start = offsets[row]!;
			const end = offsets[row + 1]!;
			if (this.#tableOf(chars, start, end).add(chars, start, end, this.size) !== this.size) continue;
			this.#keys.appendBytes(chars, start, end);
			this.size++;
			added[count++] = row;
		}
		return added.subarray(0, count);
	}

	find(keys: readonly Column[], rows: number): Int32Array {
		const { chars, offsets } = serializeKeys(keys, rows);
		const numbers = new Int32Array(rows);
		for (let row = 0; row < rows; row++) {
			const start = offsets[row]!;
			const end = offsets[row + 1]!;
			numbers[row] = this.#tableOf(chars, start, end).find(chars, start, end);
		}
		return numbers;
	}
}

/** `isSimple` stands for keys that are one number of 64 bits. */
export function makeKeyIndex(isSimple: boolean, growth: Growth = "fast", shards = 1): KeyIndex {
	return isSimple ? new NumberIndex(growth, shards) : new BytesIndex(growth, shards);
}
