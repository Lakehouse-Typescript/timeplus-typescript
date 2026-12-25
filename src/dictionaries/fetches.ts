import type { Column } from "../columns/index.ts";
import { DbError, SystemError, toDbError } from "../common/errors.ts";
import { cityHash128SeededInto } from "../common/hash/city.ts";
import { NotReady } from "../functions/not-ready.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { serializeKeys } from "../processors/hash-table/packing.ts";

/** Each query gets an error of its own, because texts are added to it on the way. */
export function copyOf(error: DbError): DbError {
	const copy = error instanceof SystemError ? new SystemError(error.number, error.message) : new DbError(error.code, error.message);
	return Object.assign(copy, error.place !== undefined && { place: error.place });
}

interface Outcome<Result> {
	readonly ready: Promise<void>;
	result?: Result;
	error?: DbError;
}

/** Tells sets of keys apart. */
function fingerprint(keys: readonly Column[]): string {
	const rows = keys[0]!.size;
	const { chars } = serializeKeys(keys, rows);
	const hash = new Int32Array(4);
	cityHash128SeededInto(chars, 0, chars.length, new Int32Array(4), hash);
	return `${rows} ${hash.join(" ")}`;
}

/** What was fetched for the keys of a block. A function that asks for it does so again after it had to wait. */
export class Fetches<Result> {
	/** By the map that all contexts of a query share. */
	readonly #outcomes = new WeakMap<QueryContext["storage"], Map<string, Outcome<Result>>>();

	/** What `fetch` gives for some keys. Throws `NotReady` when it is not there yet. */
	get(keys: readonly Column[], context: QueryContext, what: string, fetch: () => Promise<Result>): Result {
		let known = this.#outcomes.get(context.storage);
		if (!known) {
			known = new Map();
			this.#outcomes.set(context.storage, known);
		}
		const name = fingerprint(keys);
		let outcome = known.get(name);
		if (!outcome) {
			outcome = { ready: this.#run(fetch, (done) => Object.assign(outcome!, done)) };
			known.set(name, outcome);
		}
		if (outcome.error) throw copyOf(outcome.error);
		if ("result" in outcome) return outcome.result!;
		throw new NotReady(what, outcome.ready, () => known.delete(name));
	}

	async #run(fetch: () => Promise<Result>, finish: (outcome: Partial<Outcome<Result>>) => void): Promise<void> {
		try {
			finish({ result: await fetch() });
		} catch (error) {
			finish({ error: toDbError(error) });
		}
	}
}
