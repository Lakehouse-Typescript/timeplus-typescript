import { DbError } from "../common/errors.ts";
import type { Operator } from "../processors/operator.ts";
import type { PipelineModel } from "../processors/pipeline-model.ts";
import type { PlanStep } from "../processors/plan.ts";
import { TransformStep } from "../processors/steps/step.ts";
import type { EmitParams } from "./emit-params.ts";

/** Marks the chunks with the time up to which all rows have come, or with the moments at which results are wanted. */
export class WatermarkStep extends TransformStep {
	readonly name: string;
	readonly emit: EmitParams;
	/** Nothing is given before all of the history has been read. */
	readonly skipsHistory: boolean;

	constructor(input: PlanStep, emit: EmitParams, skipsHistory: boolean) {
		super(input);
		this.emit = emit;
		this.skipsHistory = skipsHistory;
		this.name = this.hasSubstreams ? "WatermarkStepWithSubstream" : "WatermarkStep";
	}

	/** Each group of `PARTITION BY` has a watermark of its own. */
	get hasSubstreams(): boolean {
		return this.input.output.shuffledBy?.kind === "substream";
	}

	get traits() {
		return { distinct: true, sorting: true, singleStream: false, streams: true, shuffling: true, rows: false };
	}

	build(_inputs: readonly Operator[]): Operator {
		throw new DbError("NOT_IMPLEMENTED", "watermarks");
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.simple("WatermarkTransform", this.header);
	}
}
