import type { Column } from "../../columns/index.ts";
import type { Header, NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { SortDescription } from "../descriptions.ts";
import type { JsonMap } from "../json-text.ts";
import type { Operator } from "../operator.ts";
import { CreatingSetsOperator, CreatingSetTransform, TransferTransform } from "../operators/creating-sets.ts";
import { IntersectOrExceptOperator, type SetOperation } from "../operators/intersect-or-except.ts";
import { StreamingUnion } from "../operators/streaming-union.ts";
import { UnionOperator } from "../operators/union.ts";
import { PipelineModel } from "../pipeline-model.ts";
import { type PlanOutput, PlanStep } from "../plan.ts";
import type { FutureSet, SetTarget } from "../sets.ts";
import { commonSortPrefix } from "../sort-description.ts";
import { TransformStep } from "./step.ts";

/** The header of several inputs with the same columns. A column stays constant only if it has one value in all of them. */
function commonHeader(inputs: readonly PlanOutput[], step: string): Header {
	const first = inputs[0]!.header;
	for (const { header } of inputs) {
		if (header.length !== first.length) {
			throw new DbError("LOGICAL_ERROR", `Block structure mismatch in ${step} stream: different number of columns`);
		}
		header.forEach((column, i) => {
			if (!column.type.equals(first[i]!.type) || column.name !== first[i]!.name) {
				throw new DbError(
					"LOGICAL_ERROR",
					`Block structure mismatch in ${step} stream: different names or types of columns: ${column.name} ${column.type.name} and ${first[i]!.name} ${first[i]!.type.name}`,
				);
			}
		});
	}
	return first.map((column, i): NameAndType => {
		const { constant } = column;
		if (!constant) return column;
		const same = inputs.every(({ header }) => header[i]!.constant?.compare(0, constant, 0, 1) === 0);
		return same ? column : { name: column.name, type: column.type };
	});
}

/** `UNION ALL`: the rows of all inputs, one input after the other, or as they come if one of them does not end. */
export class UnionStep extends PlanStep {
	readonly name: string = "Union";
	readonly maxThreads: number;

	constructor(inputs: PlanStep[], maxThreads = 0, description = "") {
		super(inputs);
		this.maxThreads = maxThreads;
		this.description = description;
	}

	protected override computeOutput(inputs: readonly PlanOutput[]): PlanOutput {
		const header = commonHeader(inputs, "UnionStep");
		const streaming = inputs.some((input) => input.streaming);
		if (inputs.length === 1) return { ...inputs[0]!, streaming };
		const scopes = ["chunk", "stream", "global"] as const;
		let columns: SortDescription = inputs[0]!.sorted?.columns ?? [];
		let scope = 2;
		for (const { sorted } of inputs) {
			columns = commonSortPrefix(columns, sorted?.columns ?? []);
			scope = Math.min(scope, sorted ? scopes.indexOf(sorted.scope) : -1);
		}
		const sorted = columns.length > 0 && scope >= 0 ? { columns, scope: scopes[Math.min(scope, 1)]! } : undefined;
		return { header, streaming, sorted };
	}

	build(inputs: readonly Operator[]): Operator {
		return this.streaming && inputs.length > 1 ? new StreamingUnion(this.header, inputs) : new UnionOperator(this.header, inputs);
	}

	override modelPipeline(inputs: readonly PipelineModel[]): PipelineModel {
		return PipelineModel.unite(inputs, this.header);
	}
}

/** `INTERSECT` and `EXCEPT`. The first input is the left side, and each further one is applied to what is left. */
export class IntersectOrExceptStep extends PlanStep {
	readonly name = "IntersectOrExcept";
	readonly operation: SetOperation;

	constructor(inputs: PlanStep[], operation: SetOperation, description = "") {
		super(inputs);
		this.operation = operation;
		this.description = description;
	}

	protected override computeOutput(inputs: readonly PlanOutput[]): PlanOutput {
		return { header: commonHeader(inputs, "IntersectOrExceptStep"), streaming: inputs.some((input) => input.streaming) };
	}

	build(inputs: readonly Operator[]): Operator {
		return new IntersectOrExceptOperator(this.header, inputs, this.operation);
	}

	override modelPipeline(inputs: readonly PipelineModel[]): PipelineModel {
		// Proton puts a Resize behind each input, but does not count it to any step.
		for (const input of inputs) input.transform("Resize", 1).take();
		return PipelineModel.unite(inputs, this.header).transform("IntersectOrExcept", 1, this.header);
	}
}

/** Puts the rows of a subquery into the set of an `IN`. Gives no rows and has no columns. */
export class CreatingSetStep extends TransformStep {
	readonly name = "CreatingSet";
	readonly target: SetTarget;
	readonly traits = { distinct: true, sorting: true, singleStream: false, streams: true, rows: true };

	constructor(input: PlanStep, target: SetTarget, description = "") {
		super(input);
		this.target = target;
		this.description = description || "Create set for subquery";
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		return this.derive(input!, []);
	}

	build([input]: readonly Operator[], _context: QueryContext): Operator {
		return new CreatingSetTransform(input!, this.target);
	}

	override describeActions(): string[] {
		return [`Set: ${this.target.key}`];
	}

	override describeActionsJson(map: JsonMap): void {
		map.add("Set", this.target.key);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.resize(1).transform("CreatingSetsTransform", 1, this.header);
	}
}

interface TransferCounter {
	/** Returns false if no more rows are wanted. */
	count(columns: readonly Column[], rows: number): boolean;
}

/** The rows of a subquery that runs here for other servers, which are counted against the limits for them. */
export class TransferStep extends TransformStep {
	readonly name = "Transfer";
	readonly #counter: () => TransferCounter;
	readonly traits = { distinct: true, sorting: true, singleStream: true, streams: false, rows: false };

	constructor(input: PlanStep, counter: () => TransferCounter) {
		super(input);
		this.description = "Rows for other servers";
		this.#counter = counter;
	}

	build([input]: readonly Operator[]): Operator {
		const counter = this.#counter();
		return new TransferTransform(input!, (columns, rows) => counter.count(columns, rows));
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.resize(1).transform("CreatingSetsTransform", 1, this.header);
	}
}

/** Runs the first input once all others, which are {@link CreatingSetStep}s, have come to their end. */
export class CreatingSetsStep extends PlanStep {
	readonly name = "CreatingSets";

	constructor(inputs: PlanStep[], description = "Create sets before main query execution") {
		super(inputs);
		this.description = description;
	}

	protected override computeOutput(inputs: readonly PlanOutput[]): PlanOutput {
		return { ...inputs[0]!, streaming: inputs.some((input) => input.streaming) };
	}

	build(inputs: readonly Operator[]): Operator {
		return inputs.length === 1 ? inputs[0]! : new CreatingSetsOperator(inputs[0]!, inputs.slice(1));
	}

	override modelPipeline(inputs: readonly PipelineModel[]): PipelineModel {
		const [main, ...sets] = inputs;
		if (sets.length === 0) return main!;
		const { streams, header } = main!;
		let ports = streams;
		for (const set of sets) ports += set.streams;
		main!.transform("DelayedPorts", streams, header, { inputs: ports });
		return main!;
	}
}

/**
 * Stands for a {@link CreatingSetsStep} until the plan is optimized: by then some sets may have been made already, to skip data
 * with an index. The driver and `EXPLAIN` replace it.
 */
export class DelayedCreatingSetsStep extends TransformStep {
	readonly name = "DelayedCreatingSets";
	readonly sets: readonly FutureSet[];
	readonly traits = { distinct: true, sorting: true, singleStream: false, streams: true, shuffling: true, rows: true };

	constructor(input: PlanStep, sets: readonly FutureSet[]) {
		super(input);
		this.sets = sets;
	}

	build(): Operator {
		throw new DbError("LOGICAL_ERROR", "Cannot build pipeline in DelayedCreatingSets. This step should be optimized out.");
	}
}
