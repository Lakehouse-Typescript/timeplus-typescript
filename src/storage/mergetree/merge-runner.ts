import type { WriteRequest } from "../stream/records.ts";
import type { Aggregation } from "../threads/aggregate-threads.ts";
import { type MergeRequest, mergeParts } from "./merge-task.ts";
import type { DataPart } from "./part.ts";

/** Does the work of the background: writes new parts into temporary folders. All else, such as putting them in their places, is up to the caller. */
export interface MergeRunner {
	/** Writes one part with the rows of others. */
	merge(request: MergeRequest): Promise<DataPart>;
	/** Writes parts with rows of the log. Gives nothing, and leaves nothing behind, if the caller has to do it. */
	write(request: WriteRequest): Promise<DataPart[] | undefined>;
	/** Groups rows with the help of other threads. Undefined if this thread should do it alone. */
	aggregate?(aggregation: Aggregation): Promise<true> | undefined;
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
	async write() {
		return undefined;
	},
	memory: 0,
	threads: 0,
	async close() {},
};
