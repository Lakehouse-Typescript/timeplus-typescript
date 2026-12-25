import type { MergingRules } from "../mergetree/merging-rules.ts";
import type { PartProgress } from "../mergetree/part-log.ts";
import type { PlainSchema } from "../mergetree/plain-schema.ts";
import type { PartTtl } from "../mergetree/ttl-info.ts";
import type { UnreadBatch } from "../stream/records.ts";
import type { AggregateTask, PieceResult } from "./aggregate-task.ts";

/** What the thread of the engine and those that write parts tell each other. */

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

/** What all tasks have, without the objects of the engine. */
export interface Task {
	readonly id: number;
	/** Names the schema, so that a thread reads it only once. */
	readonly schemaId: number;
	readonly schema: PlainSchema;
	/** Settings that the schema was made with. They count for the functions in it. */
	readonly schemaContext: PlainContext;
	readonly context: PlainContext;
	readonly rules: MergingRules;
}

/** Makes one part out of several. */
export interface MergeTask extends Task {
	readonly parts: readonly (Place & { readonly name: string })[];
	/** Where the new part goes. */
	readonly target: Place & { readonly name: string };
	readonly time: number;
	readonly removesExpired: boolean;
	readonly deduplicateBy: readonly string[] | undefined;
	readonly uuid: string | undefined;
	readonly committedSequence: number | undefined;
}

/** Makes parts out of records of the log. */
export interface WriteTask extends Task {
	/** Folder of the table. */
	readonly target: Place;
	/** The names of all new folders begin with it. */
	readonly prefix: string;
	readonly dateColumn: string | undefined;
	readonly batch: Omit<UnreadBatch, "header">;
	readonly header: readonly { readonly name: string; readonly type: string }[];
	/** One number that both sides see, see {@link taskStates}. */
	readonly state: Int32Array;
}

/** A task is done by who changes its state first, so that it is never done twice. */
export const taskStates = { waiting: 0, begun: 1, takenBack: 2 } as const;

/** A part that a thread has written. Its files do not say all about its `TTL`. */
export interface NewPart {
	readonly name: string;
	readonly path: string;
	readonly ttl: PartTtl;
}

/** What a thread begins with. */
export interface ThreadStart {
	/** The time zone of the engine, and the one for types that name none. */
	readonly timeZone: string;
	readonly typeTimeZone: string;
}

export type ToThread =
	| { readonly kind: "merge"; readonly task: MergeTask }
	| { readonly kind: "write"; readonly task: WriteTask }
	/** Ends a merge. */
	| { readonly kind: "stop"; readonly id: number }
	/** A query of which the thread does pieces, until it ends. The thread says when it is done with it. */
	| { readonly kind: "query"; readonly task: AggregateTask }
	| { readonly kind: "end"; readonly id: number };

/** What a thread says about one task. */
interface Report {
	readonly id: number;
	/** How far a merge is. */
	readonly progress?: PartProgress;
	/** Bytes that the whole thread has in use. */
	readonly memory: number;
}

export type FromThread =
	/** The code was loaded. */
	| { readonly kind: "ready" }
	| { readonly kind: "piece"; readonly id: number; readonly number: number; readonly result: PieceResult; readonly memory: number }
	/** Nothing of the query is needed any more, such as the files of its parts. */
	| { readonly kind: "ended"; readonly id: number }
	/** The piece has to be done by the engine: something is missing, or it has failed and the engine should say how. */
	| { readonly kind: "returned"; readonly id: number; readonly number: number; readonly reason: string; readonly memory: number }
	| ({ readonly kind: "progress" } & Report)
	| ({ readonly kind: "done"; readonly parts: readonly NewPart[] } & Report)
	| ({ readonly kind: "failed"; readonly code: number; readonly message: string } & Report)
	/** The task needs something that only the engine has, such as a function that a user has made. */
	| ({ readonly kind: "refused"; readonly reason: string } & Report);
