import type { Column } from "../../columns/index.ts";
import type { FetchedRows } from "./fetching.ts";

/** What a cache knows about a key. */
export const KeyState = { unknown: 0, expired: 1, found: 2 } as const;

/** Keys that were looked for in a cache. */
export interface Lookup {
	/** By key one of {@link KeyState}. */
	readonly states: Uint8Array;
	/** By key the row of the columns, or -1 if it is not known or if the source does not have it either. */
	readonly places: Int32Array;
	/** Number of rows. */
	readonly rows: number;
	/** An attribute with the values of these rows. */
	column(attribute: number): Column;
}

/** Where a cache keeps its rows. Times are in seconds. */
export interface CacheStore {
	/** Name of the layout with keys that are numbers, as `system.dictionaries` has it. */
	readonly typeName: string;
	readonly size: number;
	readonly loadFactor: number;
	readonly bytesAllocated: number;
	find(keys: readonly Column[], now: number): Lookup;
	/** Puts rows in. Keys that the source did not have are kept too. */
	add(rows: FetchedRows, missing: readonly Column[], now: number): void;
	/** The keys that have a row. */
	keys(): readonly Column[];
	close(): void;
}

/** How long rows are good for, in seconds. */
export interface CacheLifetime {
	readonly min: number;
	readonly max: number;
	/** How much longer they may be used if nothing else is allowed. */
	readonly strictMax: number;
}
