import { DbError } from "../../../common/errors.ts";
import type { KafkaConsumer } from "../../../connectors/kafka/consumer.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import type { Operator } from "../../../processors/operator.ts";
import { ChunksSource } from "../../../processors/operators/sources.ts";
import { StreamingUnion } from "../../../processors/operators/streaming-union.ts";
import { UnionOperator } from "../../../processors/operators/union.ts";
import { PipelineModel } from "../../../processors/pipeline-model.ts";
import { type PlanOutput, PlanStep } from "../../../processors/plan.ts";
import { KafkaSource, type KafkaSourceOptions } from "./source.ts";

/** Where to begin and end with a partition. */
export interface PartitionToRead extends Pick<KafkaSourceOptions, "partition" | "start" | "end" | "latest"> {
	/** It has no messages at all. */
	readonly isEmpty?: boolean;
}

export interface KafkaReading
	extends Pick<
		KafkaSourceOptions,
		"topic" | "format" | "settings" | "columns" | "traffic" | "newConsumer" | "watermarks" | "log" | "decodeKey"
	> {
	readonly partitions: readonly PartitionToRead[];
	readonly streaming: boolean;
}

/** Reads some partitions of a topic. */
export class ReadFromKafkaStep extends PlanStep {
	readonly name = "ReadFromStorage";
	override description = "KafkaExternalStream";
	readonly #reading: KafkaReading;

	constructor(reading: KafkaReading) {
		super();
		this.#reading = reading;
	}

	protected override computeOutput(): PlanOutput {
		return { header: this.#reading.columns.header, streaming: this.#reading.streaming };
	}

	build(_inputs: readonly Operator[], context: QueryContext): Operator {
		const { partitions, newConsumer, streaming } = this.#reading;
		let consumer: KafkaConsumer | undefined;
		let readers = 0;
		const shared = {
			...this.#reading,
			context,
			/** All partitions are read over the same connections. */
			consumer: () => {
				consumer ??= newConsumer();
				return consumer;
			},
			release: () => {
				if (--readers === 0) consumer?.close();
			},
		};
		const sources = partitions.map((partition) => {
			if (partition.isEmpty) return new ChunksSource("NullSource", this.header, []);
			readers++;
			return new KafkaSource({ ...shared, ...partition });
		});
		if (sources.length === 1) return sources[0]!;
		return streaming ? new StreamingUnion(this.header, sources) : new UnionOperator(this.header, sources);
	}

	override modelPipeline(_inputs: readonly PipelineModel[], { settings }: QueryContext): PipelineModel {
		const { partitions, topic, streaming } = this.#reading;
		const { header } = this;
		const model = new PipelineModel(header);
		for (const { partition, isEmpty } of partitions) {
			if (isEmpty) model.source("NullSource", 1);
			else model.source("KafkaSource", 1, header, `topic=${topic},partition=${partition}`);
		}
		const streams = settings.number("min_threads");
		if (streams <= partitions.length) return model;
		if (streaming && partitions.length > 1) {
			throw new DbError("NOT_IMPLEMENTED", `Don't support resize combination from ${partitions.length} to ${streams}.`);
		}
		model.streaming = streaming;
		return model.resize(streams);
	}
}
