import { type Column, concatColumns } from "../../columns/index.ts";
import type { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { pause } from "../../common/time-limit.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { DictionaryArguments, Found } from "../dictionary.ts";
import { Fetches } from "../fetches.ts";
import { type KeyIndex, makeKeyIndex } from "../key-index.ts";
import { readValues } from "../row-bytes.ts";
import { RowFile } from "../row-file.ts";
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
/** Row of keys whose values are in the file. */
const ON_DISK = -2;

/** Rows that nobody uses any more can stay until there are so many. */
const MOST_UNUSED = 4096;
/** The same for bytes of the file. */
const MOST_UNUSED_BYTES = 64 * 2 ** 20;

interface HybridOptions {
	/** Seconds that a row is good for. */
	readonly lifetime: number;
	/** So many rows can be in memory. When there are more, they go to the file. */
	readonly mostInMemory: number;
	readonly file: RowFile;
	/** The file goes with the dictionary. */
	readonly removesFile: boolean;
}

/** Keeps all rows that queries have asked for, each for a fixed time: the last ones in memory and the others in a file. */
class HybridHashCacheDictionary extends FetchingDictionary {
	/** Its rows cannot be read. */
	override readonly readerName = "NullSource";
	readonly typeName = "HybridHashCache";
	readonly #options: HybridOptions;
	readonly #fetches = new Fetches<Found>();
	#index: KeyIndex = makeKeyIndex(false);
	#store = new RowStore();
	/** By number of the key its row, and the second until which that is good. */
	#rows = new Int32Array(256);
	#deadlines = new Float64Array(256);
	/** By number of the key where its values are in the file. */
	#starts = new Float64Array(0);
	#lengths = new Uint32Array(0);
	/** Bytes of the file that nobody uses any more. */
	#unusedBytes = 0;
	#isClosed = false;

	constructor(args: DictionaryArguments, options: HybridOptions) {
		super(args);
		this.#options = options;
	}

	load(): void {}

	find(keys: readonly Column[], context: QueryContext): Found {
		return this.#fetches.known(keys, context) ?? this.#findNow(keys, context);
	}

	#findNow(keys: readonly Column[], context: QueryContext): Found {
		const now = Math.floor(Date.now() / 1000);
		const places = this.#index.find(keys, keys[0]!.size);
		const kept: number[] = [];
		const inFile: number[] = [];
		const wanted: number[] = [];
		for (let i = 0; i < places.length; i++) {
			const number = places[i]!;
			places[i] = -1;
			if (number < 0 || this.#deadlines[number]! < now) wanted.push(i);
			else if (this.#rows[number] === ON_DISK) inFile.push(i, number);
			else if (this.#rows[number] !== MISSING) places[i] = kept.push(this.#rows[number]!) - 1;
		}
		const numbers = new Int32Array(inFile.length / 2);
		for (let i = 0; i < numbers.length; i++) {
			places[inFile[2 * i]!] = kept.length + i;
			numbers[i] = inFile[2 * i + 1]!;
		}
		const count = kept.length + numbers.length;
		const known = kept.length === 0 ? undefined : this.#store.pick(Int32Array.from(kept));
		const read = numbers.length === 0 ? undefined : this.#readFile(numbers);
		const { attributes, keyNames } = this.structure;
		const column = (attribute: number): Column => {
			const pieces = [known?.(keyNames.length + attribute), read?.[attribute]].filter((piece) => piece !== undefined);
			return pieces.length === 0 ? attributes[attribute]!.type.createColumn() : concatColumns(pieces);
		};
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
		const deadline = Math.floor(Date.now() / 1000) + this.#options.lifetime;
		const first = this.#store.append([...keys, ...columns], rows);
		this.#put(asked, () => MISSING, deadline);
		this.#put(keys, (row) => first + row, deadline);
		if (this.#store.size > this.#options.mostInMemory + MOST_UNUSED) this.#forgetUnused();
		if (this.#store.size > this.#options.mostInMemory && !this.#isClosed) this.#writeFile();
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
			if (this.#rows[number] === ON_DISK) this.#unusedBytes += this.#lengths[number]!;
			this.#rows[number] = rowOf(row);
			this.#deadlines[number] = deadline;
		}
	}

	#numbersWhere(test: (row: number) => boolean): Int32Array {
		const numbers: number[] = [];
		for (let number = 0; number < this.#index.size; number++) if (test(this.#rows[number]!)) numbers.push(number);
		return Int32Array.from(numbers);
	}

	/** Forgets rows that others have taken the place of. */
	#forgetUnused(): void {
		const numbers = this.#numbersWhere((row) => row >= 0);
		this.#store.keepOnly(numbers.map((number) => this.#rows[number]!));
		for (const [row, number] of numbers.entries()) this.#rows[number] = row;
	}

	/** Moves all rows from memory to the file. */
	#writeFile(): void {
		const numbers = this.#numbersWhere((row) => row >= 0);
		const { attributes, keyNames } = this.structure;
		const known = this.#store.pick(numbers.map((number) => this.#rows[number]!));
		const columns = attributes.map((_, i) => known(keyNames.length + i));
		this.#place(numbers, this.#options.file.append(columns, numbers.length));
		this.#store = new RowStore();
		const { file } = this.#options;
		if (this.#unusedBytes < MOST_UNUSED_BYTES || 2 * this.#unusedBytes < file.size) return;
		const all = this.#numbersWhere((row) => row === ON_DISK);
		const starts = file.keepOnly(
			Float64Array.from(all, (number) => this.#starts[number]!),
			Uint32Array.from(all, (number) => this.#lengths[number]!),
		);
		this.#place(all, starts);
		this.#unusedBytes = 0;
	}

	/** Remembers where rows begin in the file. The last place is the end of the last one. */
	#place(numbers: Int32Array, starts: Float64Array): void {
		const { length } = this.#rows;
		if (this.#starts.length < length) {
			const [old, oldLengths] = [this.#starts, this.#lengths];
			this.#starts = new Float64Array(length);
			this.#starts.set(old);
			this.#lengths = new Uint32Array(length);
			this.#lengths.set(oldLengths);
		}
		for (const [i, number] of numbers.entries()) {
			this.#rows[number] = ON_DISK;
			this.#starts[number] = starts[i]!;
			this.#lengths[number] = starts[i + 1]! - starts[i]!;
		}
	}

	#readFile(numbers: Int32Array): readonly Column[] {
		const starts = Float64Array.from(numbers, (number) => this.#starts[number]!);
		const lengths = Uint32Array.from(numbers, (number) => this.#lengths[number]!);
		const { bytes, places } = this.#options.file.read(starts, lengths);
		return this.structure.attributes.map(({ nullValue }) => readValues(nullValue, bytes, places));
	}

	/** Queries that still use the dictionary ask the source again for what was in the file. */
	override close(): void {
		this.#isClosed = true;
		for (const number of this.#numbersWhere((row) => row === ON_DISK)) this.#deadlines[number] = -1;
		this.#options.file.close(this.#options.removesFile);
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
	const file = new RowFile(args.engine.userFiles, layoutOptions.text("path"));
	const lifetime = layoutOptions.number("ttl", 0);
	const mostInMemory = layoutOptions.number("max_hot_key_count", layoutOptions.number("in_memory_keys_max", 100000));
	const removesFile = layoutOptions.flag("cleanup_on_disk_data", layoutOptions.flag("delete_disk_data_on_shutdown", true));
	return new HybridHashCacheDictionary(args, { lifetime, mostInMemory, file, removesFile });
});
