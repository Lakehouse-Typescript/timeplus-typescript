import type { Header } from "../common/block.ts";
import type { CheckpointStates } from "./checkpoint.ts";
import type { Chunk } from "./chunk.ts";

/** A chunk, or a promise of one if it has to be waited for. `undefined` is the end. */
export type Next = Chunk | undefined | Promise<Chunk | undefined>;

/**
 * A running step of a query. Each operator pulls chunks from its inputs when it is asked for one itself.
 * Chunks without rows are allowed everywhere: streaming queries send them to carry a watermark or a checkpoint, or just to let time pass.
 */
export abstract class Operator {
	/** Name in `EXPLAIN PIPELINE`, for example `AggregatingTransform`. */
	abstract readonly name: string;
	readonly header: Header;
	readonly inputs: readonly Operator[];
	/** Number within the query, given when the query starts; names the state in checkpoints. */
	node = -1;

	constructor(header: Header, inputs: readonly Operator[] = []) {
		this.header = header;
		this.inputs = inputs;
	}

	/** The next chunk. Must not be called again before the promise of the last call is settled, nor after the end. */
	abstract next(): Next;

	/** The row of `WITH TOTALS`; there after the end. */
	totals(): Chunk | undefined {
		return this.inputs[0]?.totals();
	}

	/** The rows with the least and the greatest values, for the setting `extremes`; there after the end. */
	extremes(): Chunk | undefined {
		return this.inputs[0]?.extremes();
	}

	/** Called once when the query ends for any reason, also in the middle. Closes the inputs too. */
	close(): void {
		for (const input of this.inputs) input.close();
	}

	/** True if the operator keeps something between chunks that a checkpoint must save. */
	get hasState(): boolean {
		return false;
	}

	/** Takes the state of an earlier run over, before the first call of {@link next}. */
	restore(_states: CheckpointStates): void {}
}

/** An operator that makes at most one chunk out of each chunk. */
export abstract class Transform extends Operator {
	readonly input: Operator;
	#done = false;

	constructor(header: Header, input: Operator) {
		super(header, [input]);
		this.input = input;
	}

	/** Returns nothing to leave a chunk out. Chunks with a context must be passed on, even without rows. */
	protected abstract transform(chunk: Chunk): Chunk | undefined;

	/** Called at the end of the input; may give a last chunk. */
	protected finish(): Chunk | undefined {
		return undefined;
	}

	/** Makes the rest of the input unread: the next call gives the end. */
	protected stop(): void {
		this.#done = true;
	}

	next(): Next {
		while (!this.#done) {
			const chunk = this.input.next();
			if (chunk instanceof Promise) return this.#later(chunk);
			if (!chunk) {
				this.#done = true;
				return this.finish();
			}
			const result = this.transform(chunk);
			if (result) return result;
		}
		return undefined;
	}

	async #later(first: Promise<Chunk | undefined>): Promise<Chunk | undefined> {
		let chunk = await first;
		while (chunk) {
			const result = this.transform(chunk);
			if (result) return result;
			if (this.#done) return undefined;
			chunk = await this.input.next();
		}
		this.#done = true;
		return this.finish();
	}
}

/** An operator written as a generator, for steps that take in much before they give anything, or that have several inputs. */
export abstract class GeneratorOperator extends Operator {
	#running: AsyncGenerator<Chunk, void> | undefined;

	protected abstract run(): AsyncGenerator<Chunk, void>;

	async next(): Promise<Chunk | undefined> {
		this.#running ??= this.run();
		const { value, done } = await this.#running.next();
		return done ? undefined : (value as Chunk);
	}
}
