import type { Header } from "../common/block.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { CheckpointRequest, CheckpointStates } from "./checkpoint.ts";
import { type Chunk, type ChunkContext, emptyChunk } from "./chunk.ts";
import { type Next, Operator } from "./operator.ts";

/**
 * Reads something that does not end. It gives a chunk without rows now and then if there is nothing new, so that time goes on for
 * the query. Checkpoints begin here: the state is how far the source has read.
 */
export abstract class StreamingSource extends Operator {
	#request: CheckpointRequest | undefined;
	readonly #empty: Chunk;

	constructor(header: Header) {
		super(header);
		this.#empty = emptyChunk(header);
	}

	/** The next rows, or {@link silence}. */
	protected abstract read(): Next;

	protected abstract save(output: ByteWriter): void;

	protected abstract load(input: ByteReader): void;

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
	}
}

/** All streaming sources that an operator reads from. */
export function streamingSourcesOf(operator: Operator): StreamingSource[] {
	if (operator instanceof StreamingSource) return [operator];
	return operator.inputs.flatMap(streamingSourcesOf);
}
