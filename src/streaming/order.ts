import type { Chunk } from "../processors/chunk.ts";
import type { SortDescription } from "../processors/descriptions.ts";
import type { JsonMap } from "../processors/json-text.ts";
import { type Operator, Transform } from "../processors/operator.ts";
import { type LimitBehavior, LimitTransform, OffsetTransform } from "../processors/operators/limit.ts";
import type { PipelineModel } from "../processors/pipeline-model.ts";
import type { PlanOutput, PlanStep } from "../processors/plan.ts";
import { SortKeys } from "../processors/sort/merge-runs.ts";
import { sortPermutation } from "../processors/sort/permutation.ts";
import { sortDescriptionJson, sortDescriptionText } from "../processors/sort-description.ts";
import { TransformStep } from "../processors/steps/step.ts";

/** `ORDER BY`, `LIMIT` and `OFFSET` over streams. */

/** Sorts the rows within each chunk. Only the first ones are kept if there is a limit. */
export class PartialSortingTransform extends Transform {
	readonly name = "PartialSortingTransform";
	readonly #keys: SortKeys;
	readonly #limit: number;

	constructor(input: Operator, order: SortDescription, limit: number) {
		super(input.header, input);
		const varies = ({ name }: { readonly name: string }): boolean =>
			input.header.find((column) => column.name === name)?.constant === undefined;
		this.#keys = new SortKeys(order.filter(varies), input.header);
		this.#limit = limit;
	}

	protected transform(chunk: Chunk): Chunk {
		if (chunk.rows === 0) return chunk;
		const columns = chunk.columns.map((column) => column.full());
		const order = sortPermutation(this.#keys.of(columns), chunk.rows, this.#limit);
		if (!order) return chunk;
		return chunk.with(
			columns.map((column) => column.gather(order)),
			order.length,
		);
	}
}

/** Sorts each chunk, which is all the rows of one result. */
export class StreamingSortingStep extends TransformStep {
	readonly name = "StreamingSorting";
	readonly #order: SortDescription;
	readonly #limit: number;

	constructor(input: PlanStep, order: SortDescription, limit: number, description = "") {
		super(input);
		this.#order = order;
		this.#limit = limit;
		this.description = description;
	}

	get traits() {
		return { distinct: true, sorting: false, singleStream: true, streams: false, shuffling: true, rows: this.#limit === 0 };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		return { ...this.derive(input!, input!.header), sorted: { columns: this.#order, scope: "global" } };
	}

	build([input]: readonly Operator[]): Operator {
		return new PartialSortingTransform(input!, this.#order, this.#limit);
	}

	override describeActions(): string[] {
		const lines = [`Sort description: ${sortDescriptionText(this.#order)}`];
		if (this.#limit > 0) lines.push(`Limit ${this.#limit}`);
		return lines;
	}

	override describeActionsJson(map: JsonMap): void {
		map.add("Sort Description", sortDescriptionJson(this.#order));
		if (this.#limit > 0) map.add("Limit", this.#limit);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.simple("PartialSortingTransform", this.header, { totals: false, extremes: false });
	}
}

const limitTraits = { distinct: true, sorting: true, singleStream: false, streams: true, shuffling: true, rows: false };

export class StreamingLimitStep extends TransformStep {
	readonly name = "StreamingLimit";
	readonly limit: number;
	readonly offset: number;
	readonly #behavior: LimitBehavior;

	constructor(input: PlanStep, limit: number, offset: number, behavior: Partial<LimitBehavior> = {}, description = "") {
		super(input);
		this.limit = limit;
		this.offset = offset;
		this.#behavior = { alwaysReadTillEnd: false, withTies: false, order: [], ...behavior };
		this.description = description;
	}

	get traits() {
		return limitTraits;
	}

	get withTies(): boolean {
		return this.#behavior.withTies;
	}

	build([input]: readonly Operator[]): Operator {
		return new LimitTransform(input!, this.limit, this.offset, this.#behavior, this.name);
	}

	override describeActions(): string[] {
		const { withTies, alwaysReadTillEnd } = this.#behavior;
		const lines = [`StreamingLimit ${this.limit}`, `Offset ${this.offset}`];
		if (withTies || alwaysReadTillEnd) {
			lines.push(withTies ? `WITH TIES${alwaysReadTillEnd ? "Reads all data" : ""}` : ", Reads all data");
		}
		return lines;
	}

	override describeActionsJson(map: JsonMap): void {
		const { withTies, alwaysReadTillEnd } = this.#behavior;
		map.add("StreamingLimit", this.limit).add("Offset", this.offset).add("With Ties", withTies).add("Reads All Data", alwaysReadTillEnd);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.transform("StreamingLimit", input!.streams);
	}
}

export class StreamingOffsetStep extends TransformStep {
	readonly name = "StreamingOffset";
	readonly #offset: number;

	constructor(input: PlanStep, offset: number) {
		super(input);
		this.#offset = offset;
	}

	get traits() {
		return limitTraits;
	}

	build([input]: readonly Operator[]): Operator {
		return new OffsetTransform(input!, this.#offset, this.name);
	}

	override describeActions(): string[] {
		return [`StreamingOffset ${this.#offset}`];
	}

	override describeActionsJson(map: JsonMap): void {
		map.add("StreamingOffset", this.#offset);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.transform("StreamingOffset", input!.streams);
	}
}
