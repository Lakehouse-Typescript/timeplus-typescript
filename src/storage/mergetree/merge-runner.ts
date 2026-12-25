import { type MergeRequest, mergeParts } from "./merge-task.ts";
import type { DataPart } from "./part.ts";

/** Does the work of merges: writes a new part into its temporary folder. All else, such as putting it in its place, is up to the caller. */
export interface MergeRunner {
	merge(request: MergeRequest): Promise<DataPart>;
	/** Bytes that it has in use outside of the memory of this thread. */
	readonly memory: number;
	/** How many threads it has besides this one. */
	readonly threads: number;
	/** Called once when the engine has ended. */
	close(): Promise<void>;
}

/** Merges in the thread of the engine, which goes on with other work in between. */
export const mergesHere: MergeRunner = {
	merge: mergeParts,
	memory: 0,
	threads: 0,
	async close() {},
};
