import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import type { CheckpointStates } from "./checkpoint.ts";
import type { Chunk } from "./chunk.ts";
import { Transform } from "./operator.ts";

/** A {@link Transform} that remembers something from chunk to chunk, which goes into the checkpoints of a query that does not end. */
export abstract class StatefulTransform extends Transform {
	/** What {@link Transform.transform} is for others. */
	protected abstract compute(chunk: Chunk): Chunk | undefined;

	protected abstract save(output: ByteWriter): void;

	/** Reads what {@link save} has written. */
	protected abstract load(input: ByteReader): void;

	protected override transform(chunk: Chunk): Chunk | undefined {
		const result = this.compute(chunk);
		if (this.hasState) chunk.context?.checkpoint?.save(this.node, 1, (output) => this.save(output));
		return result;
	}

	override get hasState(): boolean {
		return true;
	}

	override restore(states: CheckpointStates): void {
		states.load(this.node, (input) => this.load(input));
	}
}
