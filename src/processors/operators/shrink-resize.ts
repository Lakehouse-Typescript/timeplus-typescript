import { type Chunk, MIN_WATERMARK, TIMEOUT_WATERMARK, type Watermark } from "../chunk.ts";
import { type Operator, Transform } from "../operator.ts";

/** Makes one stream of several inputs side by side. Its watermark is the earliest one of them. */
class ShrinkResize extends Transform {
	readonly name = "StreamingShrinkResize";
	readonly #watermarks: Watermark[];
	#earliest: Watermark = MIN_WATERMARK;

	constructor(input: Operator) {
		super(input.header, input);
		this.#watermarks = Array.from({ length: input.streams }, () => MIN_WATERMARK);
	}

	override get streams(): number {
		return 1;
	}

	protected transform(chunk: Chunk): Chunk {
		const { context } = chunk;
		if (!context || context.checkpoint) return chunk;
		const watermark = context.watermark === undefined ? undefined : this.#align(context.watermark, context.input);
		return chunk.withContext({ input: undefined, watermark, historicalStart: undefined, historicalEnd: undefined });
	}

	/** Takes the watermark of one input, or of all. Gives the earliest one if it has changed. */
	#align(watermark: Watermark, input: number | undefined): Watermark | undefined {
		if (input === undefined) this.#watermarks.fill(watermark);
		else {
			const before = this.#watermarks[input]!;
			// An input that was silent for a while, and has rows again, goes on with earlier times.
			const isBack = before === TIMEOUT_WATERMARK && watermark >= this.#earliest;
			if (watermark > before || isBack) this.#watermarks[input] = watermark;
		}
		const earliest = this.#watermarks.reduce((least, one) => (one < least ? one : least));
		if (earliest <= this.#earliest) return undefined;
		this.#earliest = earliest;
		return earliest;
	}
}

/** The rows of all inputs side by side in one stream, for operators that look at all rows of a query. */
export const inOneStream = (input: Operator): Operator => (input.streams > 1 ? new ShrinkResize(input) : input);
