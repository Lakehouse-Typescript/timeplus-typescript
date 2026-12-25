/** Engines that let worker threads do as much of their queries as possible, however small these are. For comparisons with the usual way. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineOptions } from "../src/engine.ts";
import { QueryContext, type Session } from "../src/interpreter/context.ts";
import { DiskFiles } from "../src/storage/disk-files.ts";
import { mergesHere } from "../src/storage/mergetree/merge-runner.ts";
import type { Aggregation } from "../src/storage/threads/aggregate-threads.ts";
import { MergeThreads } from "../src/storage/threads/merge-threads.ts";

const WEEK = 7 * 86_400_000;

/** They last longer than one engine. */
const threads = new MergeThreads({ idleTime: WEEK, queries: { most: 2, leastRows: 0, pieceRows: 1, onlyThreads: true } });
/** Merges stay in the thread of the engine, so that those for queries are always free. */
const merges = { ...mergesHere, aggregate: (one: Aggregation) => threads.aggregate(one) };

/** Only parts on the disk are read by threads. The folder is empty again after the test. */
export class ForcedThreads {
	readonly #folder = mkdtempSync(join(tmpdir(), "timeplus-threads-"));
	/** How many times threads grouped rows. */
	count = 0;

	get options(): Pick<EngineOptions, "files" | "merges" | "log"> {
		const log: EngineOptions["log"] = (_level, source, message) => {
			if (source === "QueryThreads" && /^Grouping \d/.test(message)) this.count++;
		};
		return { files: DiskFiles.alone(this.#folder), merges, log };
	}

	/** Waits until all threads are there. */
	start(session: Session): Promise<void> {
		return threads.warm(new QueryContext(session));
	}

	end(): void {
		rmSync(this.#folder, { recursive: true, force: true });
	}
}
