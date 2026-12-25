import type { QueryContext } from "../../interpreter/context.ts";
import type { SizeLimits, SortDescription } from "../descriptions.ts";
import type { JsonMap } from "../json-text.ts";
import type { Operator } from "../operator.ts";
import { DistinctTransform } from "../operators/distinct.ts";
import { ExtremesTransform } from "../operators/extremes.ts";
import { LimitTransform, OffsetTransform } from "../operators/limit.ts";
import { LimitByTransform } from "../operators/limit-by.ts";
import { inOneStream } from "../operators/shrink-resize.ts";
import type { PipelineModel } from "../pipeline-model.ts";
import type { PlanOutput, PlanStep } from "../plan.ts";
import { TransformStep } from "./step.ts";

const NARROWING = { distinct: true, sorting: true, singleStream: false, streams: true, shuffling: true, rows: false } as const;

export interface LimitOptions {
	/** Reads the input to its end, for totals and for `exact_rows_before_limit`. */
	readonly alwaysReadTillEnd?: boolean;
	/** `WITH TIES`: rows that are equal to the last one by {@link order} come too. */
	readonly withTies?: boolean;
	readonly order?: SortDescription;
}

/** `LIMIT` with an optional `OFFSET`. */
export class LimitStep extends TransformStep {
	readonly name = "Limit";
	readonly limit: number;
	readonly offset: number;
	readonly alwaysReadTillEnd: boolean;
	readonly withTies: boolean;
	readonly order: SortDescription;
	readonly traits = NARROWING;

	constructor(input: PlanStep, limit: number, offset: number, options: LimitOptions = {}, description = "") {
		super(input);
		this.limit = limit;
		this.offset = offset;
		this.alwaysReadTillEnd = options.alwaysReadTillEnd ?? false;
		this.withTies = options.withTies ?? false;
		this.order = options.order ?? [];
		this.description = description;
	}

	build([input]: readonly Operator[]): Operator {
		return new LimitTransform(input!, this.limit, this.offset, this);
	}

	override describeActions(): string[] {
		const lines = [`Limit ${this.limit}`, `Offset ${this.offset}`];
		if (this.withTies || this.alwaysReadTillEnd) {
			lines.push((this.withTies ? "WITH TIES" : "") + (this.alwaysReadTillEnd ? `${this.withTies ? "" : ", "}Reads all data` : ""));
		}
		return lines;
	}

	override describeActionsJson(map: JsonMap): void {
		map.add("Limit", this.limit).add("Offset", this.offset);
		map.add("With Ties", this.withTies).add("Reads All Data", this.alwaysReadTillEnd);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.transform("Limit", input!.streams);
	}
}

/** `OFFSET` without `LIMIT`. */
export class OffsetStep extends TransformStep {
	readonly name = "Offset";
	readonly offset: number;
	readonly traits = NARROWING;

	constructor(input: PlanStep, offset: number, description = "") {
		super(input);
		this.offset = offset;
		this.description = description;
	}

	build([input]: readonly Operator[]): Operator {
		return new OffsetTransform(input!, this.offset);
	}

	override describeActions(): string[] {
		return [`Offset ${this.offset}`];
	}

	override describeActionsJson(map: JsonMap): void {
		map.add("Offset", this.offset);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.transform("Offset", input!.streams);
	}
}

/** `LIMIT … BY`: some rows of each group. */
export class LimitByStep extends TransformStep {
	readonly name = "LimitBy";
	readonly length: number;
	readonly offset: number;
	readonly columns: readonly string[];
	readonly traits = { ...NARROWING, singleStream: true, streams: false };

	constructor(input: PlanStep, length: number, offset: number, columns: readonly string[], description = "") {
		super(input);
		this.length = length;
		this.offset = offset;
		this.columns = columns;
		this.description = description;
	}

	build([input]: readonly Operator[]): Operator {
		return new LimitByTransform(inOneStream(input!), this.length, this.offset, this.columns, this.streaming);
	}

	override describeActions(): string[] {
		return [`Columns: ${this.columns.join(", ") || "none"}`, `Length ${this.length}`, `Offset ${this.offset}`];
	}

	override describeActionsJson(map: JsonMap): void {
		map
			.add("Columns", [...this.columns])
			.add("Length", this.length)
			.add("Offset", this.offset);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.resize(1).simple("LimitByTransform", this.header, { totals: false, extremes: false });
	}
}

export interface DistinctOptions {
	/** `max_rows_in_distinct` and so on. */
	readonly limits: SizeLimits;
	/** No more than this many rows are needed; 0 means all. */
	readonly limitHint: number;
	/** The first of two steps, which Proton runs in each stream. */
	readonly preliminary: boolean;
	/** Use the order of the input, for `optimize_distinct_in_order`. */
	readonly inOrder: boolean;
}

/** `DISTINCT` over some columns. */
export class DistinctStep extends TransformStep {
	readonly name = "Distinct";
	readonly columns: readonly string[];
	readonly limits: SizeLimits;
	readonly preliminary: boolean;
	readonly inOrder: boolean;
	#limitHint: number;

	constructor(input: PlanStep, columns: readonly string[], options: DistinctOptions, description = "") {
		super(input);
		this.columns = columns;
		this.limits = options.limits;
		this.preliminary = options.preliminary;
		this.inOrder = options.inOrder;
		this.#limitHint = options.limitHint;
		this.description = description || (options.preliminary ? "Preliminary DISTINCT" : "");
	}

	get limitHint(): number {
		return this.#limitHint;
	}

	/** Lowers the number of rows that are needed. */
	updateLimitHint(limit: number): void {
		if (limit !== 0 && (this.#limitHint === 0 || limit < this.#limitHint)) this.#limitHint = limit;
	}

	#alreadyDistinct(input: PlanOutput): boolean {
		return input.distinct !== undefined && input.distinct.length > 0 && input.distinct.every((name) => this.columns.includes(name));
	}

	get traits() {
		const already = this.#alreadyDistinct(this.input.output);
		const same = this.preliminary || already;
		return { distinct: already, sorting: true, singleStream: !same, streams: same, rows: false };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		const output = this.derive(input!, input!.header);
		if (output.distinct?.length && (!this.preliminary || input!.singleStream)) {
			return { ...output, distinct: [...new Set([...output.distinct, ...this.columns])] };
		}
		return output;
	}

	/** The columns that the input is sorted by first, as far as they are among {@link columns}. */
	get sortedPrefix(): SortDescription {
		const sorted = this.input.output.sorted?.columns ?? [];
		const end = sorted.findIndex(({ name }) => !this.columns.includes(name));
		return end < 0 ? sorted : sorted.slice(0, end);
	}

	build([input]: readonly Operator[]): Operator {
		if (this.#alreadyDistinct(this.input.output)) return input!;
		return new DistinctTransform(
			this.preliminary ? input! : inOneStream(input!),
			this.columns,
			this.limits,
			this.#limitHint,
			this.streaming,
		);
	}

	override describeActions(): string[] {
		return [`Columns: ${this.columns.join(", ") || "none"}`];
	}

	override describeActionsJson(map: JsonMap): void {
		map.add("Columns", [...this.columns]);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		const { output } = this.input;
		if (this.#alreadyDistinct(output)) return input!;
		if (!this.preliminary) input!.resize(1);
		let name = "DistinctTransform";
		const prefix = this.inOrder ? this.sortedPrefix : [];
		if (prefix.length > 0) {
			if (this.preliminary) name = "DistinctSortedChunkTransform";
			else if (output.sorted?.scope === "global") {
				const varies = prefix.some(({ name: sorted }) => !output.header.find((column) => column.name === sorted)?.constant);
				if (prefix.length === this.columns.length) name = "DistinctSortedStreamTransform";
				else if (varies) name = "DistinctSortedTransform";
			}
		}
		return input!.simple(name, this.header, { totals: false, extremes: false });
	}
}

/** Finds the least and the greatest value of each column, for the setting `extremes`. */
export class ExtremesStep extends TransformStep {
	readonly name = "Extremes";
	readonly traits = { ...NARROWING, rows: true };

	build([input]: readonly Operator[], _context: QueryContext): Operator {
		return new ExtremesTransform(input!);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		const model = input!.dropExtremes().resize(1);
		model.add({ name: "ExtremesTransform", inputs: 1, outputs: [this.header, this.header] });
		model.extremes = true;
		return model;
	}
}
