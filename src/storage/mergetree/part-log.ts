import type { DbError } from "../../common/errors.ts";
import type { TableId } from "../table.ts";
import type { DataPart } from "./part.ts";
import type { PartName } from "./part-name.ts";

/** How far a merge or a mutation is. */
export interface PartProgress {
	/** `vertical` merges the key first, and all other columns after that. */
	algorithm: "undecided" | "vertical" | "horizontal";
	rowsRead: number;
	bytesRead: number;
	rowsWritten: number;
	bytesWritten: number;
	/** Bytes of the rows that were read and are not written yet, about. */
	memory: number;
	/** Number of the thread that does it; 1 is the one of the engine. */
	thread: number;
}

export const newProgress = (thread = 1): PartProgress => ({
	algorithm: "undecided",
	rowsRead: 0,
	bytesRead: 0,
	rowsWritten: 0,
	bytesWritten: 0,
	memory: 0,
	thread,
});

export type MergeReason = "not_a_merge" | "regular" | "ttl_delete" | "ttl_recompress";

/** Something that happened to a part, for `system.part_log`. */
export interface PartEvent {
	readonly type: "new" | "merge_start" | "merge" | "mutate_start" | "mutate" | "remove" | "move";
	readonly id: TableId;
	/** Name of the part that the event is about, also if it could not be written. */
	readonly name: PartName;
	readonly part?: DataPart | undefined;
	/** Parts that were merged or mutated. */
	readonly sources: readonly DataPart[];
	readonly milliseconds: number;
	readonly reason: MergeReason;
	readonly progress?: PartProgress | undefined;
	readonly error?: DbError | undefined;
	/** The query that made the part. */
	readonly queryId?: string | undefined;
}
