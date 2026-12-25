import type { Operator } from "../processors/operator.ts";
import type { PipelineModel } from "../processors/pipeline-model.ts";
import type { PlanOutput, PlanStep } from "../processors/plan.ts";
import { TransformStep } from "../processors/steps/step.ts";
import { LightShufflingOperator, SubstreamShufflingOperator, shuffledStreams } from "./shuffling-operators.ts";

const traits = { distinct: true, sorting: false, singleStream: false, streams: false, rows: true };

/** `PARTITION BY`: puts the rows of each group into chunks of their own, which carry the group in their context. */
export class SubstreamShufflingStep extends TransformStep {
	readonly name = "SubstreamShufflingStep";
	readonly keys: readonly string[];
	readonly #streams: number;

	constructor(input: PlanStep, keys: readonly string[], streams: number) {
		super(input);
		this.keys = keys;
		this.#streams = streams;
	}

	get traits() {
		return traits;
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		return { ...this.derive(input!, input!.header), shuffledBy: { columns: this.keys, kind: "substream" } };
	}

	build([input]: readonly Operator[]): Operator {
		return new SubstreamShufflingOperator(input!, this.keys, Math.min(input!.streams, this.#streams));
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.transform("SubstreamShufflingTransform", Math.min(input!.streams, this.#streams));
	}
}

/** `SHUFFLE BY`: puts rows with the same keys into the same stream. Streams do not wait for each other. */
export class LightShufflingStep extends TransformStep {
	readonly name = "LightShufflingStep";
	readonly keys: readonly string[];
	readonly #streams: number;

	constructor(input: PlanStep, keys: readonly string[], streams: number) {
		super(input);
		this.keys = keys;
		this.#streams = streams;
	}

	get traits() {
		return traits;
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		return { ...this.derive(input!, input!.header), shuffledBy: { columns: this.keys, kind: "light" } };
	}

	build([input]: readonly Operator[]): Operator {
		const streams = shuffledStreams(this.#streams);
		return streams === 1 && input!.streams === 1 ? input! : new LightShufflingOperator(input!, this.keys, streams);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		const streams = shuffledStreams(this.#streams);
		return input!.streams === 1 && streams === 1 ? input! : input!.transform("LightShufflingTransform", streams);
	}
}
