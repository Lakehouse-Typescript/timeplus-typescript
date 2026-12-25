import type { Header } from "../../common/block.ts";
import type { JoinDescription } from "../descriptions.ts";
import { checkJoin, type JoinSide, joinedHeader } from "../join/join.ts";
import type { Operator } from "../operator.ts";
import { FilledJoinTransform, JoinOperator, MergeJoinOperator } from "../operators/joining.ts";
import type { PipelineModel } from "../pipeline-model.ts";
import type { JsonMap } from "../json-text.ts";
import { PlanStep, type PlanOutput } from "../plan.ts";
import { TransformStep } from "./step.ts";

/** Names of the algorithms as `EXPLAIN` prints them. */
export type JoinAlgorithm =
	| "HashJoin"
	| "ConcurrentHashJoin"
	| "GraceHashJoin"
	| "PartialMergeJoin"
	| "FullSortingMergeJoin"
	| "JoinSwitcher"
	| "DirectKeyValueJoin"
	| "DirectCrossJoin";

const inequalities = { less: "LESS", less_or_equals: "LESS_OR_EQUALS", greater: "GREATER", greater_or_equals: "GREATER_OR_EQUALS" };

function describeJoin(join: JoinDescription, algorithm: JoinAlgorithm): Record<string, string> {
	const result: Record<string, string> = {
		Type: join.kind.toUpperCase(),
		Strictness: join.strictness.toUpperCase(),
		Algorithm: algorithm,
	};
	if (join.strictness === "asof") result["ASOF inequality"] = inequalities[join.asofInequality];
	if (join.clauses.length > 0) {
		result.Clauses = join.clauses
			.map(({ leftKeys, rightKeys, leftCondition, rightCondition }) => {
				const conditions = [leftCondition, rightCondition].filter(Boolean).map((condition) => ` AND ${condition}`);
				return `[(${leftKeys.join(", ")}) = (${rightKeys.join(", ")})${conditions.join("")}]`;
			})
			.join("; ");
	}
	return result;
}

export interface JoinOptions {
	readonly algorithm: JoinAlgorithm;
	readonly maxThreads: number;
	/** The rows of the left side come out in their order, for reading in the order of the sorting key. */
	readonly keepLeftOrder?: boolean;
	/** For `GraceHashJoin`: `grace_hash_join_initial_buckets` and so on. */
	readonly initialBuckets?: number;
	readonly maxBuckets?: number;
}

/** Joins two inputs. The first is the left side. */
export class JoinStep extends PlanStep {
	readonly name = "Join";
	readonly options: JoinOptions;
	#join: JoinDescription;

	constructor(left: PlanStep, right: PlanStep, join: JoinDescription, options: JoinOptions, description = "") {
		super([left, right]);
		checkJoin(left.header, right.header, join);
		this.#join = join;
		this.options = options;
		const merging = options.algorithm === "FullSortingMergeJoin";
		this.description = description || `JOIN ${merging ? "YShaped" : "FillRightFirst"}`;
	}

	get join(): JoinDescription {
		return this.#join;
	}

	/** Takes another kind of join, for outer joins that are really inner ones. */
	replaceJoin(join: JoinDescription): void {
		this.#join = join;
		this.changed();
	}

	protected override computeOutput([left, right]: readonly PlanOutput[]): PlanOutput {
		const header = joinedHeader(left!.header, this.#join);
		const { kind } = this.#join;
		const keys = left!.shuffledBy?.columns;
		const anchored = kind === "inner" || kind === "left" || kind === "cross" || kind === "comma";
		const has = (columns: Header, name: string): boolean => columns.some((column) => column.name === name);
		const kept = anchored && keys?.every((name) => has(left!.header, name) && has(header, name));
		return { header, streaming: left!.streaming || right!.streaming, shuffledBy: kept ? left!.shuffledBy : undefined };
	}

	build([left, right]: readonly Operator[]): Operator {
		const { algorithm } = this.options;
		if (algorithm === "FullSortingMergeJoin") return new MergeJoinOperator(left!, right!, this.header, this.#join);
		return new JoinOperator(left!, right!, this.header, this.#join, algorithm);
	}

	override describeActions(): string[] {
		return Object.entries(describeJoin(this.#join, this.options.algorithm)).map(([name, value]) => `${name}: ${value}`);
	}

	override describeActionsJson(map: JsonMap): void {
		for (const [name, value] of Object.entries(describeJoin(this.#join, this.options.algorithm))) map.add(name, value);
	}

	override modelPipeline([left, right]: readonly PipelineModel[]): PipelineModel {
		const { algorithm, maxThreads, keepLeftOrder } = this.options;
		const { header } = this;
		left!.dropExtremes();
		right!.dropExtremes();
		if (algorithm === "FullSortingMergeJoin") {
			left!.transform("MergeJoinTransform", 1, header, { inputs: 2 });
			return left!.resize(maxThreads);
		}
		if (!left!.totals && right!.totals) {
			left!.add({ name: "SourceFromSingleChunk", inputs: 0, outputs: [left!.header] });
			left!.totals = true;
		}
		let { streams } = left!;
		if (algorithm === "ConcurrentHashJoin" && !right!.totals) {
			if (!keepLeftOrder) {
				left!.resize(maxThreads);
				streams = maxThreads;
			}
			right!.resize(maxThreads).simple("FillingRightJoinSide", []).resize(1);
		} else {
			right!.resize(1).transform("FillingRightJoinSide", 1, [], { inputs: right!.totals ? 2 : 1 });
			right!.totals = false;
		}
		right!.resize(streams + (left!.totals ? 1 : 0));
		const delayed = algorithm === "GraceHashJoin";
		if (delayed) left!.add({ name: "DelayedJoinedBlocksTransform", inputs: 0, outputs: new Array(streams).fill([]) });
		for (let i = 0; i < streams; i++) {
			if (delayed) left!.add({ name: "DelayedJoinedBlocksWorkerTransform", inputs: 1, outputs: [header] });
			left!.add({ name: "JoiningTransform", inputs: 2, outputs: [header] });
		}
		left!.header = header;
		if (delayed) left!.transform("DelayedPorts", streams, header, { inputs: streams * 2 }).resize(streams);
		if (left!.totals) left!.add({ name: "JoiningTransform", inputs: 2, outputs: [header] });
		return left!;
	}
}

/** Joins with a right side that is there already: a table with the engine `Join`, or a dictionary. */
export class FilledJoinStep extends TransformStep {
	readonly name = "FilledJoin";
	readonly join: JoinDescription;
	readonly right: JoinSide;
	readonly algorithm: JoinAlgorithm;

	constructor(input: PlanStep, right: JoinSide, join: JoinDescription, algorithm: JoinAlgorithm, description = "Filled JOIN") {
		super(input);
		this.right = right;
		this.join = join;
		this.algorithm = algorithm;
		this.description = description;
	}

	get traits() {
		return { distinct: false, sorting: false, singleStream: false, streams: true, rows: false };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		return this.derive(input!, joinedHeader(input!.header, this.join));
	}

	build([input]: readonly Operator[]): Operator {
		return new FilledJoinTransform(input!, this.header, this.right, this.join);
	}

	override describeActions(): string[] {
		return Object.entries(describeJoin(this.join, this.algorithm)).map(([name, value]) => `${name}: ${value}`);
	}

	override describeActionsJson(map: JsonMap): void {
		for (const [name, value] of Object.entries(describeJoin(this.join, this.algorithm))) map.add(name, value);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.simple("JoiningTransform", this.header);
	}
}
