import type { MergingRules } from "../mergetree/merging-rules.ts";
import type { PartProgress } from "../mergetree/part-log.ts";
import type { PlainSchema } from "../mergetree/plain-schema.ts";
import type { PartTtl } from "../mergetree/ttl-info.ts";

/** What the thread of the engine and those that merge tell each other. */

/** A folder on the disk of this machine: where a disk begins, and the path from there. */
export interface Place {
	readonly root: string;
	readonly path: string;
}

/** The settings of a query, or of the background, in which something is computed. */
export interface PlainContext {
	readonly settings: ReadonlyMap<string, string>;
	readonly user: string;
	readonly database: string;
}

/** A merge without the objects of the engine. */
export interface MergeTask {
	readonly id: number;
	/** Names the schema, so that a thread reads it only once. */
	readonly schemaId: number;
	readonly schema: PlainSchema;
	/** Settings that the schema was made with. They count for the functions in it. */
	readonly schemaContext: PlainContext;
	readonly context: PlainContext;
	readonly parts: readonly (Place & { readonly name: string })[];
	/** Where the new part goes. */
	readonly target: Place & { readonly name: string };
	readonly rules: MergingRules;
	readonly time: number;
	readonly removesExpired: boolean;
	readonly deduplicateBy: readonly string[] | undefined;
	readonly uuid: string | undefined;
	readonly committedSequence: number | undefined;
}

/** What a thread begins with. */
export interface ThreadStart {
	/** The time zone of the engine, and the one for types that name none. */
	readonly timeZone: string;
	readonly typeTimeZone: string;
}

export type ToThread = { readonly kind: "merge"; readonly task: MergeTask } | { readonly kind: "stop"; readonly id: number };

/** What a thread says about one merge. */
interface Report {
	readonly id: number;
	readonly progress: PartProgress;
	/** Bytes that the whole thread has in use. */
	readonly memory: number;
}

export type FromThread =
	/** The code was loaded. */
	| { readonly kind: "ready" }
	| ({ readonly kind: "progress" } & Report)
	/** The part was written. Its files do not say all about its `TTL`. */
	| ({ readonly kind: "done"; readonly ttl: PartTtl } & Report)
	| ({ readonly kind: "failed"; readonly code: number; readonly message: string } & Report)
	/** The merge needs something that only the engine has, such as a function that a user has made. */
	| ({ readonly kind: "refused"; readonly reason: string } & Report);
