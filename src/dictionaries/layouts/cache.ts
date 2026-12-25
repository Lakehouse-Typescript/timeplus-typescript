import { type Column, concatColumns } from "../../columns/index.ts";
import { Block } from "../../common/block.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { untilReady } from "../../functions/not-ready.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { DictionaryArguments, Found } from "../dictionary.ts";
import { Fetches } from "../fetches.ts";
import { makeKeyIndex } from "../key-index.ts";
import { waitAfterErrors } from "../pauses.ts";
import { RepeatedError } from "../repeated-error.ts";
import { timeText } from "../sources/queries.ts";
import { type UpdateLimits, UpdateQueue } from "../update-queue.ts";
import { type CacheLifetime, type CacheStore, KeyState, type Lookup } from "./cache-store.ts";
import { layoutError } from "./checks.ts";
import { distinctKeys, type FetchedRows, FetchingDictionary, rowsOf } from "./fetching.ts";
import { MemoryCache } from "./memory-cache.ts";
import { registerLayouts } from "./registry.ts";

/** Values for keys, together with how many of these were in the cache. */
interface CacheFound extends Found {
	readonly cached: number;
	/** Keys that the source was asked for and had. */
	readonly loaded: number;
	/** Called when nobody needs the values any more. */
	release?(): void;
}

/** What came out of asking the source. */
interface Update {
	readonly rows: FetchedRows;
	/** How many keys it did not have. */
	readonly missing: number;
}

function countStates(states: Uint8Array, state: number): number {
	let count = 0;
	for (let i = 0; i < states.length; i++) if (states[i] === state) count++;
	return count;
}

const nowInSeconds = (): number => Math.floor(Date.now() / 1000);

/** Keeps the rows that queries have asked for, and asks the source for others. */
class CacheDictionary extends FetchingDictionary {
	readonly #store: CacheStore;
	readonly #allowExpired: boolean;
	readonly #updates: UpdateQueue;
	readonly #fetches = new Fetches<CacheFound>();
	#hitCount = 0;
	#errors = 0;
	/** Milliseconds since 1970 until which the source is left alone after an error. */
	#nextTry = 0;
	#lastError: DbError | undefined;

	constructor(args: DictionaryArguments, store: CacheStore, limits: UpdateLimits, allowExpired: boolean) {
		super(args);
		if (!args.source.canLoadKeys) {
			throw new DbError("UNSUPPORTED_METHOD", `${this.fullName}: source cannot be used with CacheDictionary`);
		}
		this.#store = store;
		this.#allowExpired = allowExpired;
		this.#updates = new UpdateQueue(this, limits);
	}

	get typeName(): string {
		const { typeName } = this.#store;
		return this.isSimple ? typeName : typeName.replace("Cache", "ComplexKeyCache");
	}

	load(): void {}

	override close(): void {
		this.#store.close();
	}

	find(keys: readonly Column[], context: QueryContext): CacheFound {
		return this.#fetches.known(keys, context) ?? this.#findNow(keys, context);
	}

	#findNow(keys: readonly Column[], context: QueryContext): CacheFound {
		const lookup = this.#store.find(keys, nowInSeconds());
		const cached = countStates(lookup.states, KeyState.found);
		const expired = countStates(lookup.states, KeyState.expired);
		const wanted = lookup.states.length - cached;
		if (wanted === 0 || (this.#allowExpired && expired === wanted)) {
			// The new rows are for the queries that come later, and so are errors.
			if (expired > 0) {
				const update = this.#update(this.#wantedKeys(keys, lookup));
				update.then(({ missing }) => this.count(0, expired - missing)).catch(() => {});
			}
			return { places: lookup.places, column: lookup.column, cached, loaded: 0 };
		}
		return this.#fetches.get(keys, context, `Rows of dictionary ${this.fullName}`, async (release) => {
			const { rows, missing } = await this.#answer(this.#update(this.#wantedKeys(keys, lookup)));
			return { ...this.#joined(keys, lookup, rows), cached, loaded: wanted - missing, release };
		});
	}

	/** Those that are not in the cache, or have been there for too long. */
	#wantedKeys(keys: readonly Column[], { states }: Lookup): readonly Column[] {
		const rows = Int32Array.from(states.keys()).filter((row) => states[row] !== KeyState.found);
		const wanted = keys.map((key) => key.gather(rows));
		return distinctKeys(wanted, this.isSimple);
	}

	/** Puts values from the cache and new ones together. */
	#joined(keys: readonly Column[], lookup: Lookup, fetched: FetchedRows): Found {
		const { states } = lookup;
		const places = rowsOf(fetched, keys);
		for (let i = 0; i < places.length; i++) {
			if (states[i] === KeyState.found) places[i] = lookup.places[i]!;
			else if (places[i]! >= 0) places[i]! += lookup.rows;
		}
		const column = (attribute: number): Column => {
			const added = fetched.columns[attribute]!;
			return lookup.rows === 0 ? added : concatColumns([lookup.column(attribute), added]);
		};
		return { places, column };
	}

	async #answer(update: Promise<Update>): Promise<Update> {
		let failure: DbError | undefined;
		const failed = update.catch((error) => {
			failure = toDbError(error);
		});
		const done = await this.#updates.answer(failed);
		if (done) return done;
		throw new RepeatedError("CACHE_DICTIONARY_UPDATE_FAIL", `Update failed for dictionary '${this.fullName}': `, failure!);
	}

	/** Asks the source for some keys, and puts what it says into the cache. */
	#update(keys: readonly Column[]): Promise<Update> {
		return this.#updates.run(async () => {
			const now = Date.now();
			if (now <= this.#nextTry) {
				throw new DbError(
					"CACHE_DICTIONARY_UPDATE_FAIL",
					"Query contains keys that are not present in cache or expired. " +
						`Could not update cache dictionary ${this.fullName} now, ` +
						`because nearest update is scheduled at ${timeText(this.#nextTry, this.engine.timeZone)}. Try again later.`,
				);
			}
			try {
				const rows = await this.fetch(keys);
				const missing = this.#missingAmong(keys, rows);
				this.#store.add(
					rows,
					keys.map((key) => key.gather(missing)),
					nowInSeconds(),
				);
				this.#errors = 0;
				this.#nextTry = 0;
				this.#lastError = undefined;
				return { rows, missing: missing.length };
			} catch (error) {
				const reason = toDbError(error);
				this.#lastError = reason;
				this.#nextTry = now + 1000 * waitAfterErrors(++this.#errors);
				const next = timeText(this.#nextTry, this.engine.timeZone);
				const message = `Could not update cache dictionary '${this.fullName}', next update is scheduled at ${next}: ${reason.display()}`;
				this.engine.log("error", "ExternalDictionaries", message);
				throw new RepeatedError("CACHE_DICTIONARY_UPDATE_FAIL", `Update failed for dictionary ${this.fullName} : `, reason);
			}
		});
	}

	/** Rows of the keys that the source does not have, in the order in which Proton puts them into the cache. */
	#missingAmong(keys: readonly Column[], { index }: FetchedRows): Uint32Array {
		const count = keys[0]!.size;
		const places = index.find(keys, count);
		if (!places.includes(-1)) return new Uint32Array(0);
		const asked = makeKeyIndex(this.isSimple);
		asked.add(keys, count);
		return asked.order().filter((row) => places[row]! < 0);
	}

	protected override countKeys({ places, cached, loaded, release }: CacheFound): void {
		this.count(places.length, cached + loaded);
		this.#hitCount += cached;
		release?.();
	}

	protected override countLookups(_names: readonly string[], found: Found): void {
		this.countKeys(found as CacheFound);
	}

	/** The rows that are in the cache. */
	async *read(names: readonly string[], maxBlockSize: number, context: QueryContext): AsyncIterable<Block> {
		const { keyHeader, attributes } = this.structure;
		const all = this.#store.keys();
		const rows = all[0]!.size;
		const wanted = names.filter((name) => attributes.some((attribute) => attribute.name === name));
		for (let start = 0; start < rows; start += maxBlockSize) {
			const count = Math.min(rows - start, maxBlockSize);
			const keys = all.map((key) => key.slice(start, start + count));
			const values = await untilReady(async () => this.values(wanted, keys, undefined, context));
			const columns = names.map((name) => {
				const key = keyHeader.findIndex((column) => column.name === name);
				if (key >= 0) return { ...keyHeader[key]!, column: keys[key]! };
				return { name, type: this.structure.attribute(name).type, column: values[wanted.indexOf(name)]! };
			});
			yield new Block(columns, count);
		}
	}

	get elementCount(): number {
		return this.#store.size;
	}

	get bytesAllocated(): number {
		return this.#store.bytesAllocated;
	}

	override get loadFactor(): number {
		return this.#store.loadFactor;
	}

	override get hitRate(): number {
		return this.queryCount === 0 ? 0 : this.#hitCount / this.queryCount;
	}

	override get canBeUpdated(): boolean {
		return false;
	}

	override get lastError(): DbError | undefined {
		return this.#lastError;
	}
}

/** Checks what the layouts with a cache have in common. */
export function checkCache(args: DictionaryArguments, isComplex: boolean): void {
	const { layout, structure, needsRows } = args.config;
	const what = `dictionary of layout '${layout}'`;
	if (!isComplex && !structure.id) throw layoutError("UNSUPPORTED_METHOD", args, `${what} 'key' is not supported`);
	if (isComplex && structure.id) throw layoutError("UNSUPPORTED_METHOD", args, `${what} 'id' is not supported`);
	if (structure.range) {
		const message = `${what} elements .structure.range_min and .structure.range_max must be defined only for a dictionary of layout 'range_hashed'`;
		throw layoutError("BAD_ARGUMENTS", args, message);
	}
	if (needsRows) throw layoutError("BAD_ARGUMENTS", args, `cache ${what} cannot have 'require_nonempty' attribute set`);
}

export function settingError(
	args: DictionaryArguments,
	code: "BAD_ARGUMENTS" | "TOO_SMALL_BUFFER_SIZE",
	name: string,
	rule: string,
): DbError {
	return layoutError(code, args, `dictionary of layout '${args.config.layout}' setting '${name}' ${rule}`);
}

export function readLimits(args: DictionaryArguments): UpdateLimits {
	const { layoutOptions } = args.config;
	const waiting = layoutOptions.number("max_update_queue_size", 100000);
	if (waiting === 0) throw settingError(args, "TOO_SMALL_BUFFER_SIZE", "max_update_queue_size", "must be greater than 0");
	const pushTime = layoutOptions.number("update_queue_push_timeout_milliseconds", 10);
	if (pushTime < 10) {
		throw settingError(args, "BAD_ARGUMENTS", "update_queue_push_timeout_milliseconds", "must be greater or equal than 10");
	}
	const answerTime = layoutOptions.number("query_wait_timeout_milliseconds", 60000);
	const running = layoutOptions.number("max_threads_for_updates", 4);
	if (running === 0) throw settingError(args, "BAD_ARGUMENTS", "max_threads_for_updates", "must be greater than 0");
	return { running, waiting, pushTime, answerTime };
}

function readLifetime({ config: { lifetime, layoutOptions } }: DictionaryArguments): CacheLifetime {
	return { ...lifetime, strictMax: layoutOptions.number("strict_max_lifetime_seconds", lifetime.max) };
}

/** Registers a layout that keeps rows in a store of its own, for keys that are numbers and for others. */
export function registerCache(name: string, makeStore: (args: DictionaryArguments, lifetime: CacheLifetime) => CacheStore): void {
	registerLayouts(name, (args) => {
		const { layout, layoutOptions } = args.config;
		checkCache(args, layout !== name);
		const allowExpired = layoutOptions.flag("allow_read_expired_keys", false);
		const limits = readLimits(args);
		return new CacheDictionary(args, makeStore(args, readLifetime(args)), limits, allowExpired);
	});
}

registerCache("cache", (args, lifetime) => {
	const { structure, layoutOptions } = args.config;
	const size = layoutOptions.number("size_in_cells");
	if (size === 0) throw settingError(args, "TOO_SMALL_BUFFER_SIZE", "size_in_cells", "must be greater than 0");
	return new MemoryCache(structure, size, lifetime);
});
