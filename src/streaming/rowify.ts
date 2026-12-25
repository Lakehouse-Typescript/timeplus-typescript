import type { Chunk } from "../processors/chunk.ts";
import { type Next, Operator } from "../processors/operator.ts";
import type { PipelineModel } from "../processors/pipeline-model.ts";
import { TransformStep } from "../processors/steps/step.ts";

/** Gives each row in a chunk of its own, for `rowify(stream)`. */
export class RowifyTransform extends Operator {
	readonly name = "RowifyTransform";
	readonly #input: Operator;
	#chunk: Chunk | undefined;
	#row = 0;

	constructor(input: Operator) {
		super(input.header, [input]);
		this.#input = input;
	}

	next(): Next {
		if (this.#chunk) return this.#take();
		const next = this.#input.next();
		return next instanceof Promise ? next.then((chunk) => this.#start(chunk)) : this.#start(next);
	}

	#start(chunk: Chunk | undefined): Chunk | undefined {
		if (!chunk || chunk.rows <= 1) return chunk;
		this.#chunk = chunk;
		this.#row = 0;
		return this.#take();
	}

	/** Watermarks and requests for checkpoints come with the last row. */
	#take(): Chunk {
		const chunk = this.#chunk!;
		const row = this.#row++;
		const single = chunk.slice(row, row + 1);
		if (this.#row < chunk.rows) return single.context ? single.withContext(nothing(single.context)) : single;
		this.#chunk = undefined;
		return single;
	}
}

const nothing = (context: object): Record<string, undefined> => Object.fromEntries(Object.keys(context).map((key) => [key, undefined]));

export class RowifyStep extends TransformStep {
	readonly name = "RowifyTransformStep";

	get traits() {
		return { distinct: true, sorting: true, singleStream: false, streams: true, rows: true };
	}

	build([input]: readonly Operator[]): Operator {
		return new RowifyTransform(input!);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.simple("RowifyTransform", this.header);
	}
}
