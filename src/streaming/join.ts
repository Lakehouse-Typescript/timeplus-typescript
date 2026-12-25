import { DbError } from "../common/errors.ts";
import { deltaColumn } from "../interpreter/rewrite/walk.ts";
import type { JoinDescription } from "../processors/descriptions.ts";
import { joinedHeader } from "../processors/join/join.ts";
import type { Operator } from "../processors/operator.ts";
import type { PipelineModel } from "../processors/pipeline-model.ts";
import { type PlanOutput, PlanStep } from "../processors/plan.ts";
import { types } from "../types/index.ts";

export interface StreamingJoinOptions {
	/** Rows are kept on disk if they do not fit into memory. */
	readonly hybrid: boolean;
	/** The rows are spread over this many joins by their keys. */
	readonly lanes: number;
	/** The result is a changelog, with a `_tp_delta` of its own. */
	readonly changelog: boolean;
}

/** Joins two inputs that never end: rows of each side are kept to be joined with later ones of the other side. */
export class StreamingJoinStep extends PlanStep {
	readonly name: string;
	readonly join: JoinDescription;
	readonly options: StreamingJoinOptions;

	constructor(left: PlanStep, right: PlanStep, join: JoinDescription, options: StreamingJoinOptions) {
		super([left, right]);
		this.name = `${options.lanes > 1 ? "Concurrent" : ""}${options.hybrid ? "Hybrid" : "Memory"}HashJoin`;
		this.join = join;
		this.options = options;
		this.description = "JOIN FillRightFirst";
	}

	protected override computeOutput([left]: readonly PlanOutput[]): PlanOutput {
		const header = joinedHeader(left!.header, this.join).filter(({ name }) => !name.endsWith(deltaColumn));
		if (this.options.changelog) header.push({ name: deltaColumn, type: types.int8 });
		return { header, streaming: true };
	}

	build(): Operator {
		throw new DbError("NOT_IMPLEMENTED", "Joins of two streams are not supported");
	}

	override modelPipeline([left, right]: readonly PipelineModel[]): PipelineModel {
		if (left!.totals || right!.totals) throw new DbError("NOT_IMPLEMENTED", "Streaming join doesn't support totals");
		const { lanes } = this.options;
		left!.dropExtremes();
		right!.dropExtremes();
		left!.resize(lanes);
		right!.resize(lanes);
		for (let i = 0; i < lanes; i++) left!.add({ name: "StreamingJoinTransform", inputs: 2, outputs: [this.header] });
		left!.header = this.header;
		return left!;
	}
}
