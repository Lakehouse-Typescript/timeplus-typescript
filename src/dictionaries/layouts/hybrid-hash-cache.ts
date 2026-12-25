import { type Column, concatColumns } from "../../columns/index.ts";
import type { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { pause } from "../../common/time-limit.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { DictionaryArguments, Found } from "../dictionary.ts";
import { Fetches } from "../fetches.ts";
import { type KeyIndex, makeKeyIndex } from "../key-index.ts";
import { RowStore } from "../row-store.ts";
import { checkCache, readLimits } from "./cache.ts";
import { distinctKeys, type FetchedRows, FetchingDictionary, rowsOf } from "./fetching.ts";
import { registerComplexLayout } from "./registry.ts";

/** Bytes of a cell of the table that Proton keeps the keys in. */
const CELL_BYTES = 48;

/** How often a source is asked that cannot be reached, with a second in between. */
const TRIES = 10;

/** Row of keys that the source does not have. */
const MISSING = -1;

/** Rows that nobody uses any more can stay until there are so many. */
const MOST_UNUSED = 4096;

/** Keeps all rows that queries have asked for, each for a fixed time. Proton puts some of them on disk, here they stay in memory. */
class HybridHashCacheDictionary extends FetchingDictionary {
	/** Its rows cannot be read. */
	override readonly readerName = "NullSource";
	readonly typeName = "HybridHashCache";
	readonly #lifetime: number;
	readonly #fetches = new Fetches<Found>();
	#index: KeyIndex = makeKeyIndex(false);
	readonly #store = new RowStore();
	/** By number of the key its row, and the second until which that is good. */
	#rows = new Int32Array(256);
	#deadlines = new Float64Array(256);

	constructor(args: DictionaryArguments, lifetime: number) {
		super(args);
		this.#lifetime = lifetime;
	}

	load(): void {}

	find(keys: readonly Column[], context: QueryContext): Found {
		return this.#fetches.known(keys, context) ?? this.#findNow(keys, context);
	}

	#findNow(keys: readonly Column[], context: QueryContext): Found {
		const now = Math.floor(Date.now() / 1000);
		const places = this.#index.find(keys, keys[0]!.size);
		const kept = new Int32Array(places.length);
		const wanted: number[] = [];
		let count = 0;
		for (let i = 0; i < places.length; i++) {
			const number = places[i]!;
			if (number < 0 || this.#deadlines[number]! < now) {
				wanted.push(i);
				places[i] = -1;
			} else if (this.#rows[number] === MISSING) places[i] = -1;
			else {
				kept[count] = this.#rows[number]!;
				places[i] = count++;
			}
		}
		const known = count === 0 ? undefined : this.#store.pick(kept.subarray(0, count));
		const { attributes, keyNames } = this.structure;
		const column = (attribute: number): Column => known?.(keyNames.length + attribute) ?? attributes[attribute]!.type.createColumn();
		if (wanted.length === 0) return { places, column };
		const rows = Int32Array.from(wanted);
		const asked = distinctKeys(
			keys.map((key) => key.gather(rows)),
			false,
		);
		return this.#fetches.get(keys, context, `Rows of dictionary ${this.fullName}`, async (release) => {
			const fetched = await this.#tryToFetch(asked);
			this.#keep(asked, fetched);
			const added = rowsOf(fetched, keys);
			for (const row of wanted) if (added[row]! >= 0) places[row] = count + added[row]!;
			return { places, column: (attribute) => concatColumns([column(attribute), fetched.columns[attribute]!]), release };
		});
	}

	async #tryToFetch(keys: readonly Column[]): Promise<FetchedRows> {
		for (let attempt = 1; ; attempt++) {
			try {
				return await this.fetch(keys);
			} catch (error) {
				if (attempt === TRIES || !(error instanceof DbError) || error.codeName !== "NETWORK_ERROR") throw error;
				await pause(1000);
			}
		}
	}

	#keep(asked: readonly Column[], { keys, columns, rows }: FetchedRows): void {
		const deadline = Math.floor(Date.now() / 1000) + this.#lifetime;
		const first = this.#store.append([...keys, ...columns], rows);
		this.#put(asked, () => MISSING, deadline);
		this.#put(keys, (row) => first + row, deadline);
		if (this.#store.size > 2 * this.#index.size + MOST_UNUSED) this.#forgetUnused();
	}

	/** Gives keys their rows. */
	#put(keys: readonly Column[], rowOf: (row: number) => number, deadline: number): void {
		const count = keys[0]!.size;
		this.#index.add(keys, count);
		if (this.#index.size > this.#rows.length) {
			const size = Math.max(this.#index.size, 2 * this.#rows.length);
			const [rows, deadlines] = [this.#rows, this.#deadlines];
			this.#rows = new Int32Array(size);
			this.#rows.set(rows);
			this.#deadlines = new Float64Array(size);
			this.#deadlines.set(deadlines);
		}
		for (const [row, number] of this.#index.find(keys, count).entries()) {
			this.#rows[number] = rowOf(row);
			this.#deadlines[number] = deadline;
		}
	}

	/** Rows that others have taken the place of. */
	#forgetUnused(): void {
		const numbers = Int32Array.from({ length: this.#index.size }, (_, number) => number).filter((number) => this.#rows[number] !== MISSING);
		this.#store.keepOnly(numbers.map((number) => this.#rows[number]!));
		for (const [row, number] of numbers.entries()) this.#rows[number] = row;
	}

	/** Proton does not count anything here. */
	protected override countKeys(found: Found & { release?(): void }): void {
		found.release?.();
	}

	protected override countLookups(_names: readonly string[], found: Found): void {
		this.countKeys(found);
	}

	override hasKeys(): Uint8Array {
		throw new DbError("NOT_IMPLEMENTED", "hasKeys is not implemented");
	}

	protected override get hasHierarchy(): boolean {
		return false;
	}

	/** Proton does not show what is in there. */
	read(): Iterable<Block> {
		return [];
	}

	get elementCount(): number {
		return this.#index.size;
	}

	get bytesAllocated(): number {
		let cells = 0;
		while (cells - (cells >> 3) < this.#index.size) cells = 2 * cells + 1;
		return cells * CELL_BYTES;
	}

	override get hitRate(): number {
		return 0;
	}

	override get canBeUpdated(): boolean {
		return false;
	}
}

registerComplexLayout("hybrid_hash_cache", (args) => {
	checkCache(args, true);
	const { layoutOptions } = args.config;
	readLimits(args);
	layoutOptions.text("path");
	const lifetime = layoutOptions.number("ttl", 0);
	layoutOptions.number("max_hot_key_count", layoutOptions.number("in_memory_keys_max", 100000));
	layoutOptions.flag("cleanup_on_disk_data", layoutOptions.flag("delete_disk_data_on_shutdown", true));
	return new HybridHashCacheDictionary(args, lifetime);
});
