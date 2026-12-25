import { Block, type Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { RemoteAddress, RemoteInsert } from "../../dictionaries/sources/remote.ts";
import type { Chunk } from "../../processors/chunk.ts";
import type { Sharding } from "../stream/sharding.ts";
import type { Sink } from "../table.ts";

/** A block has one piece for each shard. */
const wholeBlocks = { rows: Number.POSITIVE_INFINITY, bytes: Number.POSITIVE_INFINITY };

export interface RemoteSinkOptions {
	/** Where the shards are. */
	readonly places: readonly RemoteAddress[];
	open(shard: number): Promise<RemoteInsert>;
	/** `insert_distributed_timeout` */
	readonly mostSeconds: number;
	/** The only shard that gets rows. */
	readonly only?: number | undefined;
}

/** What one shard got so far. */
interface Job {
	readonly shard: number;
	insert?: RemoteInsert;
	started: number;
	blocks: number;
	rows: number;
	milliseconds: number;
	slowest: number;
}

/** Sends rows to their shards. */
export class RemoteSink implements Sink {
	readonly header: Header;
	readonly #choose: Sharding | (() => number);
	readonly #options: RemoteSinkOptions;
	readonly #jobs: Job[];
	#start: number | undefined;

	/** The shard is the same for all rows of a block, or each row has its own. */
	constructor(header: Header, choose: Sharding | (() => number), options: RemoteSinkOptions) {
		this.header = header;
		this.#choose = choose;
		this.#options = options;
		const { places, only } = options;
		const shards = only === undefined ? places.map((_, shard) => shard) : [only];
		this.#jobs = shards.map((shard) => ({ shard, started: 0, blocks: 0, rows: 0, milliseconds: 0, slowest: 0 }));
	}

	/** What errors say about the rows that were sent. */
	#status(): string {
		const lines = this.#jobs.map(({ shard, started, blocks, rows, milliseconds, slowest }) => {
			const { host, port } = this.#options.places[shard]!;
			const more = started > 1 ? `, the slowest block ${slowest} ms` : "";
			const pace = started > 0 ? ` (average ${Math.floor(milliseconds / started)} ms per block${more})` : "";
			return `Wrote ${blocks} blocks and ${rows} rows on shard ${shard} replica 0, ${host}:${port}${pace}\n`;
		});
		return `Insertion status:\n${lines.join("")}`;
	}

	async #tell(work: () => Promise<void>): Promise<void> {
		try {
			await work();
		} catch (error) {
			if (error instanceof DbError) error.addMessage(this.#status());
			throw error;
		}
	}

	async #send(job: Job, block: Block | undefined): Promise<void> {
		const start = performance.now();
		job.started++;
		try {
			if (!block) return;
			job.insert ??= await this.#options.open(job.shard);
			await job.insert.write(block);
			job.blocks++;
			job.rows += block.rows;
		} finally {
			const milliseconds = Math.floor(performance.now() - start);
			job.milliseconds += milliseconds;
			job.slowest = Math.max(job.slowest, milliseconds);
		}
	}

	async write({ columns, rows }: Chunk): Promise<void> {
		this.#start ??= performance.now();
		const block = new Block(
			this.header.map(({ name, type }, i) => ({ name, type, column: columns[i]!.full() })),
			rows,
		);
		const choose = this.#choose;
		const isOne = typeof choose === "function";
		const pieces = isOne ? [{ shard: choose(), block }] : choose.split(block, wholeBlocks);
		const byShard = new Map(pieces.map((piece) => [piece.shard, piece.block]));
		const jobs = isOne ? this.#jobs.filter(({ shard }) => byShard.has(shard)) : this.#jobs;
		await this.#tell(async () => {
			for (const job of jobs) await this.#send(job, byShard.get(job.shard));
			const { mostSeconds } = this.#options;
			if (mostSeconds > 0 && Math.floor((performance.now() - this.#start!) / 1000) > mostSeconds) {
				throw new DbError("TIMEOUT_EXCEEDED", "Synchronous distributed insert timeout exceeded.");
			}
		});
	}

	finish(): Promise<void> {
		return this.#tell(async () => {
			for (const { insert } of this.#jobs) await insert?.finish();
		});
	}

	abort(error: unknown): void {
		for (const { insert } of this.#jobs) insert?.abort(error);
	}
}
