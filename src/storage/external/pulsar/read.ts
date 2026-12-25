import { DbError } from "../../../common/errors.ts";
import type { MessageId } from "../../../connectors/pulsar/messages.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import type { Operator } from "../../../processors/operator.ts";
import { StreamingUnion } from "../../../processors/operators/streaming-union.ts";
import { UnionOperator } from "../../../processors/operators/union.ts";
import { PipelineModel } from "../../../processors/pipeline-model.ts";
import { type PlanOutput, PlanStep } from "../../../processors/plan.ts";
import { PulsarSource, type PulsarSourceOptions } from "./source.ts";

export interface PulsarReading
	extends Pick<PulsarSourceOptions, "client" | "url" | "name" | "columns" | "format" | "settings" | "traffic" | "bookmarks" | "log"> {
	/** The topic itself, or the partitions that are wanted. */
	readonly parts: readonly { readonly topic: string; readonly start: MessageId | number }[];
	readonly streaming: boolean;
}

/** Reads the partitions of a topic. */
export class ReadFromPulsarStep extends PlanStep {
	readonly name = "ReadFromStorage";
	override description = "PulsarExternalStream";
	readonly #reading: PulsarReading;

	constructor(reading: PulsarReading) {
		super();
		this.#reading = reading;
	}

	protected override computeOutput(): PlanOutput {
		return { header: this.#reading.columns.header, streaming: this.#reading.streaming };
	}

	build(_inputs: readonly Operator[], context: QueryContext): Operator {
		const { parts, streaming } = this.#reading;
		const sources = parts.map((part) => new PulsarSource({ ...this.#reading, ...part, isFinite: !streaming, context }));
		if (sources.length === 1) return sources[0]!;
		return streaming ? new StreamingUnion(this.header, sources) : new UnionOperator(this.header, sources);
	}

	override modelPipeline(_inputs: readonly PipelineModel[], { settings }: QueryContext): PipelineModel {
		const { parts, streaming } = this.#reading;
		const model = new PipelineModel(this.header);
		for (const { topic } of parts) model.source("PulsarSource", 1, this.header, `topic=${topic}`);
		const streams = settings.number("min_threads");
		if (streams <= parts.length) return model;
		if (streaming && parts.length > 1) {
			throw new DbError("NOT_IMPLEMENTED", `Don't support resize combination from ${parts.length} to ${streams}.`);
		}
		model.streaming = streaming;
		return model.resize(streams);
	}
}
