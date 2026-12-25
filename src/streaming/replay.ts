import { DbError } from "../common/errors.ts";
import type { Operator } from "../processors/operator.ts";
import type { PipelineModel } from "../processors/pipeline-model.ts";
import type { PlanStep } from "../processors/plan.ts";
import { TransformStep } from "../processors/steps/step.ts";

export interface ReplayOptions {
	/** 1 is as fast as the rows came in. */
	readonly speed: number;
	/** The column with the time that the pauses are taken from. */
	readonly timeColumn: string;
	/** The last sequence number of each shard; rows after it are new ones. */
	readonly lastSequences: readonly bigint[];
	readonly start?: string | undefined;
	readonly end?: string | undefined;
}

/** Gives the old rows of a stream at the speed at which they came in, for the setting `replay_speed`. */
export class ReplayStep extends TransformStep {
	readonly name = "ReplayStep";
	readonly options: ReplayOptions;

	constructor(input: PlanStep, options: ReplayOptions) {
		super(input);
		this.options = options;
	}

	get traits() {
		return { distinct: true, sorting: true, singleStream: false, streams: true, rows: false };
	}

	build(_inputs: readonly Operator[]): Operator {
		throw new DbError("NOT_IMPLEMENTED", "replay_speed");
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.simple("ReplayStreamTransform", this.header);
	}
}
