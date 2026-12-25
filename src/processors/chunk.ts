import type { Column } from "../columns/index.ts";
import type { Header } from "../common/block.ts";
import type { CheckpointRequest } from "./checkpoint.ts";

/** No event with a time up to this one will come any more. Counted in ticks of the time column: seconds for datetime, 10^-scale for datetime64. */
export type Watermark = bigint;
/** Before the first event. */
export const MIN_WATERMARK: Watermark = -(1n << 63n) + 1n;
/** Sent when a source has been silent for as long as `TIMEOUT` says: all windows close. */
export const TIMEOUT_WATERMARK: Watermark = (1n << 63n) - 1n;

/** What a chunk of a streaming query says besides its rows. */
export interface ChunkContext {
	readonly watermark?: Watermark;
	/**
	 * A request to save states. It travels through the query on a chunk without rows, and each operator saves its state when it
	 * passes.
	 */
	readonly checkpoint?: CheckpointRequest;
	/** The rows belong to one group of `PARTITION BY`. A byte string made of the keys. */
	readonly substream?: string;
	/** Milliseconds since 1970 when the rows were added to the stream. */
	readonly appendTime?: number;
	/** The last sequence number of the rows. */
	readonly sequence?: number;
	/**
	 * The next rows belong to these, as what comes in the place of a retraction; there must be no result in between.
	 * {@link avoidWatermark} is set too.
	 */
	readonly consecutive?: boolean;
	/** The rows are old ones that a query reads before it goes on with new ones. */
	readonly historicalStart?: boolean;
	readonly historicalEnd?: boolean;
	/** The watermark must not be moved by these rows. */
	readonly avoidWatermark?: boolean;
	/** The one row stands for all groups beyond `max_rows_to_group_by`. */
	readonly overflow?: boolean;
	/** Which of several inputs side by side, such as the shards of a stream, the rows come from. Each has a watermark of its own. */
	readonly input?: number;
	/** More rows from the same place come at once, before other inputs have a turn. */
	readonly hasMore?: boolean;
	/** Only one of several inputs has come to the watermark so far. What puts the rows of all of them together again waits for the others. */
	readonly isAhead?: boolean;
}

/** Columns of the same length on their way through a query. The {@link Operator} that gives them knows their names and types. */
export class Chunk {
	readonly columns: readonly Column[];
	readonly rows: number;
	readonly context: ChunkContext | undefined;

	constructor(columns: readonly Column[], rows: number, context?: ChunkContext) {
		this.columns = columns;
		this.rows = rows;
		this.context = context;
	}

	/** The same context on other columns. */
	with(columns: readonly Column[], rows: number = this.rows): Chunk {
		return new Chunk(columns, rows, this.context);
	}

	/** The same rows with parts of the context changed. A part that is `undefined` goes away. */
	withContext(change: { [K in keyof ChunkContext]?: ChunkContext[K] | undefined }): Chunk {
		const context: Record<string, unknown> = { ...this.context, ...change };
		let filled = false;
		for (const key in context) {
			if (context[key] === undefined) delete context[key];
			else filled = true;
		}
		return new Chunk(this.columns, this.rows, filled ? (context as ChunkContext) : undefined);
	}

	slice(start: number, end: number): Chunk {
		if (start === 0 && end === this.rows) return this;
		return this.with(
			this.columns.map((column) => column.slice(start, end)),
			end - start,
		);
	}

	get byteSize(): number {
		let total = 0;
		for (const column of this.columns) total += column.byteSize();
		return total;
	}
}

/** A chunk without rows, for something that only the context says. */
export function emptyChunk(header: Header, context?: ChunkContext): Chunk {
	return new Chunk(
		header.map(({ type }) => type.defaults(0)),
		0,
		context,
	);
}
