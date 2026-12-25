import type { Header } from "../../common/block.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { Chunk } from "../chunk.ts";
import type { Operator } from "../operator.ts";
import { ChunksSource } from "../operators/sources.ts";
import { PipelineModel } from "../pipeline-model.ts";
import { type PlanOutput, PlanStep } from "../plan.ts";

/** Gives no rows. */
export class ReadNothingStep extends PlanStep {
	readonly name = "ReadNothing";
	readonly #output: PlanOutput;

	constructor(header: Header, streaming = false, description = "") {
		super();
		this.#output = { header, streaming, singleStream: true };
		this.description = description;
	}

	protected override computeOutput(): PlanOutput {
		return this.#output;
	}

	build(): Operator {
		return new ChunksSource("NullSource", this.header, []);
	}

	override modelPipeline(): PipelineModel {
		return new PipelineModel(this.header).source("NullSource", 1);
	}
}

export interface PreparedSourceOptions {
	readonly streaming?: boolean;
	/** Name of the processor. */
	readonly processor?: string;
	/** What `EXPLAIN PIPELINE` says about the processor. */
	readonly processorDescription?: string;
	/** Streams that Proton would have here, for `EXPLAIN PIPELINE`. */
	readonly streams?: number;
	/** Streams that Proton spreads the rows over right after they were read. */
	readonly resizedTo?: number;
	readonly description?: string;
	/** Name of the step itself, for tables that have a name of their own, such as `ReadFromStorage`. */
	readonly name?: string;
	/** More about the rows. */
	readonly output?: Partial<PlanOutput>;
}

/** Reads chunks that are there already, or what an operator gives that is made for each run. */
export class ReadFromPreparedSourceStep extends PlanStep {
	readonly name: string;
	readonly #output: PlanOutput;
	readonly #source: readonly Chunk[] | ((context: QueryContext) => Operator);
	readonly #processor: string;
	readonly #processorDescription: string | undefined;
	readonly #streams: number;
	readonly #resizedTo: number;

	constructor(header: Header, source: readonly Chunk[] | ((context: QueryContext) => Operator), options: PreparedSourceOptions = {}) {
		super();
		this.name = options.name ?? "ReadFromPreparedSource";
		this.#output = { header, streaming: options.streaming ?? false, ...options.output };
		this.#source = source;
		this.#processor = options.processor ?? "SourceFromSingleChunk";
		this.#processorDescription = options.processorDescription;
		this.#streams = options.streams ?? 1;
		this.#resizedTo = Math.max(this.#streams, options.resizedTo ?? 0);
		this.description = options.description ?? "";
	}

	protected override computeOutput(): PlanOutput {
		return this.#output;
	}

	build(_inputs: readonly Operator[], context: QueryContext): Operator {
		return typeof this.#source === "function" ? this.#source(context) : new ChunksSource(this.#processor, this.header, this.#source);
	}

	override modelPipeline(): PipelineModel {
		return new PipelineModel(this.header)
			.source(this.#processor, this.#streams, this.header, this.#processorDescription)
			.resize(this.#resizedTo);
	}
}
