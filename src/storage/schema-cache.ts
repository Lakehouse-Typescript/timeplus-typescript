import type { ByteString } from "../common/bstr.ts";
import type { EventCounters } from "../common/counters.ts";
import type { ColumnsDescription } from "./columns.ts";

/** Columns that were found in data, see `system.schema_inference_cache`. */
export interface KnownSchema {
	/** The path or the address of the data. */
	readonly source: ByteString;
	readonly format: string;
	/** The settings that the columns depend on. */
	readonly key: ByteString;
	readonly columns: ColumnsDescription;
	/** Seconds since 1970. */
	readonly registered: number;
}

/** Tells when data were changed, in seconds since 1970; undefined if nobody knows. */
export type LastChange = (source: ByteString) => number | undefined | Promise<number | undefined>;

const idOf = ({ source, format, key }: Pick<KnownSchema, "source" | "format" | "key">): string => [source, format, key].join("\0");

/** Remembers the columns of files or addresses, so that not every query has to look into the data. */
export class SchemaCache {
	/** Those that were used last stand at the end. */
	readonly #schemas = new Map<string, KnownSchema>();
	readonly #most: number;

	constructor(most = 4096) {
		this.#most = most;
	}

	/** The columns of the first source that has not changed since they were found. */
	async find(
		sources: readonly ByteString[],
		format: string,
		key: ByteString,
		changed: LastChange,
		counters: EventCounters,
	): Promise<ColumnsDescription | undefined> {
		for (const source of sources) {
			const id = idOf({ source, format, key });
			const known = this.#schemas.get(id);
			if (!known) {
				counters.add("SchemaInferenceCacheMisses");
				continue;
			}
			const time = await changed(source);
			if (time === undefined) continue;
			this.#schemas.delete(id);
			if (time >= known.registered) {
				counters.add("SchemaInferenceCacheInvalidations");
				continue;
			}
			this.#schemas.set(id, known);
			counters.add("SchemaInferenceCacheHits");
			return known.columns;
		}
		return undefined;
	}

	add(sources: readonly ByteString[], format: string, key: ByteString, columns: ColumnsDescription, counters: EventCounters): void {
		const registered = Math.floor(Date.now() / 1000);
		for (const source of sources) {
			const id = idOf({ source, format, key });
			if (this.#schemas.has(id)) continue;
			this.#schemas.set(id, { source, format, key, columns, registered });
			if (this.#schemas.size <= this.#most) continue;
			this.#schemas.delete(this.#schemas.keys().next().value!);
			counters.add("SchemaInferenceCacheEvictions");
		}
	}

	[Symbol.iterator](): Iterator<KnownSchema> {
		return this.#schemas.values();
	}
}
