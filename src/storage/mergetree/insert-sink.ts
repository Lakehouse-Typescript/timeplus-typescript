import { Block, type Header } from "../../common/block.ts";
import { bandwidth } from "../../interpreter/bandwidth.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { Chunk } from "../../processors/chunk.ts";
import type { Sink } from "../table.ts";
import { blockIdOf } from "./dedup-log.ts";
import { type PartsTarget, writePartitions } from "./insert.ts";
import type { DataPart } from "./part.ts";
import { folderOf, type PartStore } from "./part-store.ts";
import type { PartSchema } from "./schema.ts";

interface WrittenPart {
	readonly part: DataPart;
	/** Time of `performance.now()` when it was begun. */
	readonly started: number;
	/** What the client calls this block, if it wants the same block to count only once. */
	readonly token: string;
}

/** Writes the rows of a block, with all physical columns, into parts that nobody sees until they are committed: one for each partition. */
export function writeParts(
	store: PartStore,
	block: Block,
	context: QueryContext,
	sequences?: Parameters<typeof writePartitions>[3],
	schema: PartSchema = store.schema,
): DataPart[] {
	const { files, memory, folder, rules, dateColumn } = store;
	const choose: PartsTarget["choose"] = (bytes, moves) => store.reserve({ bytes, moves, isInsert: true }).files;
	const written = writePartitions(block, { files, choose, memory, folder, schema, rules, dateColumn }, context, sequences);
	for (const part of written) store.temporary.add(folderOf(part.path));
	return written;
}

/** Writes the rows of an `INSERT` as new parts, one for each partition of each block. */
export class InsertSink implements Sink {
	readonly header: Header;
	readonly #store: PartStore;
	readonly #schema: PartSchema;
	readonly #context: QueryContext;
	readonly #added: (parts: readonly DataPart[]) => void;
	#waiting: WrittenPart[] = [];
	#blocks = 0;

	/** `added` hears of parts once they can be read. */
	constructor(store: PartStore, context: QueryContext, added: (parts: readonly DataPart[]) => void) {
		this.#store = store;
		this.#schema = store.schema;
		this.#context = context;
		this.#added = added;
		this.header = store.physicalHeader;
	}

	write({ columns, rows }: Chunk): void | Promise<void> {
		if (rows === 0) return undefined;
		const block = new Block(
			this.header.map(({ name, type }, i) => ({ name, type, column: columns[i]!.full() })),
			rows,
		);
		const token = this.#context.settings.string("insert_deduplication_token");
		const started = performance.now();
		const written = writeParts(this.#store, block, this.#context, undefined, this.#schema).map((part) => ({
			part,
			started,
			token: token ? `${token}_${this.#blocks++}` : "",
		}));
		// What was written before comes first. If that fails, these rows are of no use either.
		const before = this.#waiting;
		this.#waiting = [...before, ...written];
		const pause = this.#pauseAfter(written);
		return pause ? pause.then(() => this.#commit(before.length)) : this.#commit(before.length);
	}

	/** Waits as long as the limits for the bytes of the query want it. */
	#pauseAfter(written: readonly WrittenPart[]): Promise<void> | undefined {
		const { counters, abort } = this.#context;
		const waits = written.map(({ part }) => {
			const limit = part.inMemory ? undefined : bandwidth(this.#context, part.files.prepare ? "remote write" : "local write");
			return limit?.pass(part.bytes, counters, abort.signal);
		});
		return waits.some((wait) => wait) ? Promise.all(waits).then(() => {}) : undefined;
	}

	/** Lets queries read the first of the parts that wait. Gives nothing if there is no need to wait for a disk. */
	#commit(count: number): void | Promise<void> {
		const parts = this.#waiting.slice(0, count).map(({ part }) => part);
		const safe = this.#store.settled(parts);
		if (!safe) {
			this.#add(count);
			return undefined;
		}
		return safe.then(() => {
			this.#add(count);
			return this.#store.settled(parts);
		});
	}

	#add(count: number): void {
		const store = this.#store;
		const added: DataPart[] = [];
		for (const { part, started, token } of this.#waiting.splice(0, count)) {
			store.assignBlock(part);
			const known = store.deduplication.isOn ? store.deduplication.add(blockIdOf(part, token), part.name) : undefined;
			if (known) {
				store.log("information", `Block already exists as part ${known}; ignoring it`);
				store.discard(part);
				continue;
			}
			store.commit(part);
			store.recordNew([part], started, this.#context.queryId);
			added.push(part);
		}
		if (added.length > 0) this.#added(added);
	}

	flush(): void | Promise<void> {
		return this.#commit(this.#waiting.length);
	}

	finish(): void | Promise<void> {
		return this.#commit(this.#waiting.length);
	}

	abort(): void {
		for (const { part } of this.#waiting) this.#store.discard(part);
		this.#waiting = [];
	}
}
