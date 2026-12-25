import { DbError } from "../../common/errors.ts";
import type { JoinDescription } from "../../processors/descriptions.ts";
import { joinedHeader } from "../../processors/join/join.ts";
import type { Operator } from "../../processors/operator.ts";
import type { PipelineModel } from "../../processors/pipeline-model.ts";
import { type PlanOutput, PlanStep } from "../../processors/plan.ts";
import { JoinStep } from "../../processors/steps/join.ts";
import { types } from "../../types/index.ts";
import { steadyClock } from "../clock.ts";
import { ConcurrentHashJoin, checkStreamingKeys, deltaColumn, type HashJoinOptions, StreamingHashJoin } from "./hash-join.ts";
import { AligningJoinOperator, type Alignment, checkAlignment, EnrichingJoinOperator, StreamingJoinOperator } from "./operators.ts";

export interface StreamingJoinOptions extends HashJoinOptions {
	/** The rows are spread over this many joins by their keys. */
	readonly lanes: number;
	/** Rows wait for those of the other side by their times, for `lag_behind`. */
	readonly alignment?: Alignment | undefined;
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
		checkStreamingKeys(left.header, right.header, join, options);
	}

	protected override computeOutput([left]: readonly PlanOutput[]): PlanOutput {
		const header = joinedHeader(left!.header, this.join).filter(({ name }) => !name.endsWith(deltaColumn));
		if (this.options.changelog) header.push({ name: deltaColumn, type: types.int8 });
		return { header, streaming: true };
	}

	get #transform(): string {
		const { hybrid, alignment } = this.options;
		return `${hybrid ? "Hybrid" : ""}StreamingJoinTransform${alignment ? "WithAlignment" : ""}`;
	}

	build([left, right]: readonly Operator[]): Operator {
		const { join, options } = this;
		const { lanes, alignment } = options;
		const joining =
			lanes > 1
				? new ConcurrentHashJoin(lanes, left!.header, right!.header, this.header, join, options)
				: new StreamingHashJoin(left!.header, right!.header, this.header, join, options);
		if (!alignment) return new StreamingJoinOperator(this.#transform, this.header, left!, right!, joining);
		return new AligningJoinOperator(this.#transform, this.header, left!, right!, joining, alignment, steadyClock);
	}

	override modelPipeline([left, right]: readonly PipelineModel[]): PipelineModel {
		if (left!.totals || right!.totals) throw new DbError("NOT_IMPLEMENTED", "Streaming join doesn't support totals");
		const { lanes, alignment } = this.options;
		if (alignment) checkAlignment(this.inputs[0]!.header, this.inputs[1]!.header, alignment);
		left!.dropExtremes();
		right!.dropExtremes();
		left!.resize(lanes);
		right!.resize(lanes);
		for (let i = 0; i < lanes; i++) left!.add({ name: this.#transform, inputs: 2, outputs: [this.header] });
		left!.header = this.header;
		return left!;
	}
}

/** Joins a stream with a table in the way of `default_hash_join = 'hybrid'`. */
export class EnrichingJoinStep extends JoinStep {
	readonly #options: HashJoinOptions;

	constructor(left: PlanStep, right: PlanStep, join: JoinDescription, options: HashJoinOptions, lanes: number) {
		super(left, right, join, { algorithm: lanes > 1 ? "ConcurrentHybridHashJoin" : "HybridHashJoin", maxThreads: lanes });
		this.#options = options;
		checkStreamingKeys(left.header, right.header, join, options);
	}

	override build([left, right]: readonly Operator[]): Operator {
		const join = new StreamingHashJoin(left!.header, right!.header, this.header, this.join, this.#options);
		return new EnrichingJoinOperator(this.header, left!, right!, join);
	}
}
