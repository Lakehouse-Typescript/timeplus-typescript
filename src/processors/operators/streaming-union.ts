import type { Header } from "../../common/block.ts";
import type { CheckpointRequest } from "../checkpoint.ts";
import { type Chunk, emptyChunk } from "../chunk.ts";
import { type Next, Operator } from "../operator.ts";
import { withoutConstants } from "./union.ts";

/** An input of {@link StreamingUnion}. */
interface Side {
	readonly index: number;
	readonly input: Operator;
	/** What the input was asked for already. */
	pending: Promise<void> | undefined;
	/** What has come, and is not passed on yet. */
	ready: { readonly chunk: Chunk | undefined } | undefined;
	failed: { readonly error: unknown } | undefined;
	/** Waits until the same request has come from the others. */
	checkpoint: CheckpointRequest | undefined;
	ended: boolean;
}

/** The rows of all inputs as they come, for inputs that do not end. */
export class StreamingUnion extends Operator {
	readonly name = "Union";
	readonly #sides: Side[];
	/** How many streams the inputs before each one have. They are numbered in the same way every time, as checkpoints need. */
	readonly #before: readonly number[];
	/** The input that is asked first. */
	#turn = 0;
	/** The input whose rows were given last. */
	last: Operator | undefined;

	constructor(header: Header, inputs: readonly Operator[]) {
		super(header, inputs);
		this.#sides = inputs.map((input, index) => {
			return { index, input, pending: undefined, ready: undefined, failed: undefined, checkpoint: undefined, ended: false };
		});
		let streams = 0;
		this.#before = inputs.map((input) => (streams += input.streams) - input.streams);
	}

	/** Inputs that have given rows already which still wait here. */
	get waiting(): readonly Operator[] {
		return this.#sides.flatMap(({ input, ready }) => (ready?.chunk?.rows ? input : []));
	}

	override get streams(): number {
		return this.inputs.reduce((sum, { streams }) => sum + streams, 0);
	}

	next(): Next {
		return this.#take() ?? (this.#sides.every(({ ended }) => ended) ? undefined : this.#wait());
	}

	async #wait(): Promise<Chunk | undefined> {
		for (;;) {
			await Promise.race(this.#sides.flatMap(({ pending }) => pending ?? []));
			const chunk = this.#take();
			if (chunk || this.#sides.every(({ ended }) => ended)) return chunk;
		}
	}

	/** Asks each input, and gives the first chunk that is there. */
	#take(): Chunk | undefined {
		const count = this.#sides.length;
		for (let i = 0; i < count; i++) {
			const side = this.#sides[(this.#turn + i) % count]!;
			while (!side.ended && !side.checkpoint) {
				this.#ask(side);
				if (side.failed) throw side.failed.error;
				if (!side.ready) break;
				const { chunk } = side.ready;
				side.ready = undefined;
				if (!chunk) {
					side.ended = true;
					break;
				}
				if (chunk.context?.checkpoint) {
					side.checkpoint = chunk.context.checkpoint;
					break;
				}
				this.#turn = (side.index + 1) % count;
				if (chunk.rows > 0) this.last = side.input;
				return this.#mark(withoutConstants(chunk, this.header), side.index);
			}
		}
		return this.#passCheckpoint();
	}

	#mark(chunk: Chunk, index: number): Chunk {
		if (chunk.rows === 0 && !chunk.context) return chunk;
		return chunk.withContext({ input: this.#before[index]! + (chunk.context?.input ?? 0) });
	}

	#ask(side: Side): void {
		if (side.pending || side.ready || side.failed) return;
		const next = side.input.next();
		if (!(next instanceof Promise)) {
			side.ready = { chunk: next };
			return;
		}
		side.pending = next.then(
			(chunk) => {
				side.pending = undefined;
				side.ready = { chunk };
			},
			(error) => {
				side.pending = undefined;
				side.failed = { error };
			},
		);
	}

	/** Sends a request on when it has come from all inputs, so that the rows before it are the ones that the sources have counted. */
	#passCheckpoint(): Chunk | undefined {
		const open = this.#sides.filter(({ ended }) => !ended);
		const checkpoint = this.#sides.find((side) => side.checkpoint)?.checkpoint;
		if (!checkpoint || open.some((side) => !side.checkpoint)) return undefined;
		for (const side of this.#sides) side.checkpoint = undefined;
		return emptyChunk(this.header, { checkpoint });
	}

	override totals(): undefined {
		return undefined;
	}

	override extremes(): undefined {
		return undefined;
	}
}
