import type { QueryContext } from "../interpreter/context.ts";
import type { Operator } from "../processors/operator.ts";
import type { PipelineModel } from "../processors/pipeline-model.ts";
import type { PlanStep } from "../processors/plan.ts";
import { TransformStep } from "../processors/steps/step.ts";
import type { EmitParams } from "./emit-params.ts";
import { SubstreamWatermarkOperator, WatermarkOperator } from "./watermark-operators.ts";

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

	build([input]: readonly Operator[], context: QueryContext): Operator {
		const Kind = this.hasSubstreams ? SubstreamWatermarkOperator : WatermarkOperator;
		const name = this.#processor;
		const report = (message: string): void => context.engine.log("warning", name, message);
		return new Kind(name, input!, { emit: this.emit, skipsHistory: this.skipsHistory, report });
	}

	get #processor(): string {
		return `${this.emit.mode === "periodic" ? "Periodic" : ""}WatermarkTransform${this.hasSubstreams ? "WithSubstream" : ""}`;
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.simple(this.#processor, this.header);
	}
}
