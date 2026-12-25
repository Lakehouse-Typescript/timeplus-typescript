import type { Header } from "../common/block.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { CheckpointRequest, CheckpointStates } from "./checkpoint.ts";
import { type Chunk, type ChunkContext, emptyChunk } from "./chunk.ts";
import { type Next, Operator } from "./operator.ts";

/** A range of sequence numbers, with both ends. */
export interface SequenceRange {
	readonly start: number;
	readonly end: number;
}

/** What is known of a source from outside. */
export interface SourceFacts {
	readonly name: string;
	/** What it reads, for example the name of a stream and the number of a shard. */
	readonly description: string;
	/** The records that it has given last; -1 if there were none. */
	readonly processed: SequenceRange;
	/** Milliseconds since 1970 when the last of them was written, as far as the source knows that, or 0. */
	readonly processedTime: number;
	/** The last record that a checkpoint knows of. */
	readonly saved: number;
	/** The first and the last record that there are. */
	readonly available: SequenceRange;
}

/**
 * Reads something that does not end. It gives a chunk without rows now and then if there is nothing new, so that time goes on for
 * the query. Checkpoints begin here: the state is how far the source has read.
 */
export abstract class StreamingSource extends Operator {
	/** After an error of its own, {@link facts} say which records it could not read, so that a view can go on without them. */
	readonly namesBadRecords: boolean = false;
	#request: CheckpointRequest | undefined;
	readonly #empty: Chunk;
	/** The position that the last checkpoint knows of; none if there was no checkpoint. */
	#saved: number | undefined;

	constructor(header: Header) {
		super(header);
		this.#empty = emptyChunk(header);
	}

	/**
	 * Takes its place, so that it gives all that comes from now on. Views wait for this before they say that they are there; in other
	 * queries the first {@link next} has to do it.
	 */
	open(): Promise<void> | void {}

	/** The next rows, or {@link silence}. */
	protected abstract read(): Next;

	protected abstract save(output: ByteWriter): void;

	protected abstract load(input: ByteReader): void;

	/** The last record that the query knows, so that a checkpoint has something to say if it has changed. */
	get position(): number {
		return -1;
	}

	/** The first record that can still be read. */
	get firstAvailable(): number {
		return -1;
	}

	get facts(): SourceFacts {
		const { name, position } = this;
		const nothing = { start: -1, end: -1 };
		return { name, description: name, processed: nothing, processedTime: 0, saved: this.#saved ?? position, available: nothing };
	}

	/** Records as they came from outside, to look for what is wrong with them. Streams have none, since they are read as columns. */
	rawRecords(_range: SequenceRange): Promise<readonly string[]> | readonly string[] {
		return [];
	}

	/** True if a checkpoint would save something new. That is so for the first one: rows that come while the query is away must be read. */
	get hasNews(): boolean {
		return this.#saved !== this.position;
	}

	/** Does not give these records, since the query cannot do anything with them. */
	leaveOut(_ranges: readonly SequenceRange[]): void {}

	/** Goes on with the record `sn`; for a query that has read the ones before from somewhere else. */
	restartAt(_sn: number): void {
		throw new DbError("NOT_IMPLEMENTED", `${this.name} cannot start at a sequence number`);
	}

	/** Saves the state before anything else is read, and sends the request through the query. */
	requestCheckpoint(request: CheckpointRequest): void {
		this.#request = request;
	}

	/** A chunk that says that there is nothing new. */
	protected silence(context?: ChunkContext): Chunk {
		return context ? this.#empty.withContext(context) : this.#empty;
	}

	next(): Next {
		const checkpoint = this.#request;
		if (!checkpoint) return this.read();
		this.#request = undefined;
		checkpoint.save(this.node, 1, (output) => this.save(output));
		this.#saved = this.position;
		return this.silence({ checkpoint });
	}

	override totals(): undefined {
		return undefined;
	}

	override extremes(): undefined {
		return undefined;
	}

	override get hasState(): boolean {
		return true;
	}

	override restore(states: CheckpointStates): void {
		states.load(this.node, (input) => this.load(input));
		this.#saved = this.position;
	}
}

/** All streaming sources that an operator reads from. */
export function streamingSourcesOf(operator: Operator): StreamingSource[] {
	if (operator instanceof StreamingSource) return [operator];
	return operator.inputs.flatMap(streamingSourcesOf);
}
