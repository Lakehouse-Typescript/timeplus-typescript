import type { Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { QueryContext } from "../interpreter/context.ts";
import type { PlanStep } from "./plan.ts";

/** One processor of the pipeline that Proton builds for a query. */
export interface ProcessorModel {
	readonly name: string;
	readonly inputs: number;
	/** The header of each output. */
	readonly outputs: readonly Header[];
	readonly description?: string | undefined;
}

/**
 * The pipeline that Proton would build, with its many streams and helpers such as `Resize`. Here a query runs in one stream, so
 * this is only for `EXPLAIN PIPELINE`.
 */
export class PipelineModel {
	header: Header;
	/** Streams side by side. */
	streams = 0;
	/** There is an output for the row of `WITH TOTALS`. */
	totals = false;
	extremes = false;
	/** The rows come from a stream and do not end. */
	streaming = false;
	/** Processors in the order in which they were added since the last {@link take}. */
	#added: ProcessorModel[] = [];

	constructor(header: Header) {
		this.header = header;
	}

	/** Starts with sources side by side. */
	source(name: string, streams: number, header: Header = this.header, description?: string): this {
		this.header = header;
		this.streams += streams;
		for (let i = 0; i < streams; i++) this.#added.push({ name, inputs: 0, outputs: [header], description });
		return this;
	}

	add(processor: ProcessorModel): void {
		this.#added.push(processor);
	}

	/** One processor in each stream. By default the outputs for totals and extremes get one too. */
	simple(
		name: string,
		header: Header = this.header,
		options: { totals?: string | false; extremes?: string | false; description?: string } = {},
	): this {
		const { description } = options;
		const processor = (its: string): ProcessorModel => ({ name: its, inputs: 1, outputs: [header], description });
		for (let i = 0; i < this.streams; i++) this.#added.push(processor(name));
		if (this.totals && options.totals !== false) this.#added.push(processor(options.totals ?? name));
		if (this.extremes && options.extremes !== false) this.#added.push(processor(options.extremes ?? name));
		this.header = header;
		return this;
	}

	/** One processor over all streams. */
	transform(name: string, outputs: number, header: Header = this.header, options: { inputs?: number; description?: string } = {}): this {
		const list: Header[] = new Array(outputs).fill(header);
		this.#added.push({ name, inputs: options.inputs ?? this.streams, outputs: list, description: options.description });
		this.header = header;
		this.streams = outputs;
		return this;
	}

	/** One processor in each stream that spreads the rows over so many others. */
	shuffle(name: string, streams: number): this {
		for (let i = 0; i < this.streams; i++) this.#added.push({ name, inputs: 1, outputs: new Array(streams).fill(this.header) });
		this.streams = streams;
		return this;
	}

	resize(streams: number, force = false, strict = false): this {
		if (this.streams === 0) throw new DbError("LOGICAL_ERROR", "Cannot resize an empty Pipe");
		if (!force && streams === this.streams) return this;
		if (!this.streaming) return this.transform(strict ? "StrictResize" : "Resize", streams);
		const kind = streams === this.streams ? "Strict" : streams === 1 ? "Shrink" : "Expand";
		return this.transform(`Streaming${kind}Resize`, streams);
	}

	dropTotals(): this {
		if (this.totals) this.#added.push({ name: "NullSink", inputs: 1, outputs: [] });
		this.totals = false;
		return this;
	}

	dropExtremes(): this {
		if (this.extremes) this.#added.push({ name: "NullSink", inputs: 1, outputs: [] });
		this.extremes = false;
		return this;
	}

	/** Hands out the processors that were added since the last call. */
	take(): ProcessorModel[] {
		const added = this.#added;
		this.#added = [];
		return added;
	}

	/** Streams of several pipelines side by side. */
	static unite(models: readonly PipelineModel[], header: Header): PipelineModel {
		const filled = models.filter((model) => model.streams > 0);
		if (filled.length === 1) return filled[0]!;
		const result = new PipelineModel(header);
		for (const model of filled) result.streams += model.streams;
		for (const kind of ["totals", "extremes"] as const) {
			const count = filled.filter((model) => model[kind]).length;
			if (count === 0) continue;
			result[kind] = true;
			if (count === 1) continue;
			if (kind === "totals") {
				result.add({ name: "Concat", inputs: count, outputs: [header] });
				result.add({ name: "Limit", inputs: 1, outputs: [header] });
			} else {
				result.add({ name: "Resize", inputs: count, outputs: [header] });
				result.add({ name: "ExtremesTransform", inputs: 1, outputs: [header, header] });
				result.add({ name: "EmptySink", inputs: 1, outputs: [] });
			}
		}
		return result;
	}
}

/** The pipeline of a step and all that is below it. */
export function modelOf(step: PlanStep, context: QueryContext): PipelineModel {
	const model = step.modelPipeline(
		step.inputs.map((input) => modelOf(input, context)),
		context,
	);
	model.streaming = step.streaming;
	return model;
}
