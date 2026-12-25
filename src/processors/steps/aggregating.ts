import type { Header, NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { Settings } from "../../common/settings.ts";
import type { ActionsDag } from "../../interpreter/actions.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { types } from "../../types/index.ts";
import { type AggregationParams, aggregatedHeader, explainAggregation, explainAggregationJson } from "../aggregation-params.ts";
import type { AggregateDescription, SortDescription } from "../descriptions.ts";
import { describeActions, describeActionsJson } from "../explain-actions.ts";
import type { JsonMap } from "../json-text.ts";
import type { Operator } from "../operator.ts";
import { AggregatingTransform, GroupingSetsTransform, MergingAggregatedTransform } from "../operators/aggregating.ts";
import { CubeTransform, RollupTransform } from "../operators/rollup.ts";
import { TotalsHavingTransform, type TotalsMode } from "../operators/totals-having.ts";
import type { PipelineModel } from "../pipeline-model.ts";
import type { PlanOutput, PlanStep } from "../plan.ts";
import { sortDescriptionText } from "../sort-description.ts";
import { filteredHeader } from "./expression.ts";
import { TransformStep } from "./step.ts";

export const GROUPING_SET_COLUMN = "__grouping_set";

function withGroupingSet(header: Header): Header {
	return [{ name: GROUPING_SET_COLUMN, type: types.uint64 }, ...header];
}

const NOTHING_KEPT = { distinct: false, sorting: false, singleStream: false, streams: false, rows: false } as const;

/** One of `GROUPING SETS`: the keys that it groups by, and those that it does not. */
export interface GroupingSet {
	readonly usedKeys: readonly string[];
	readonly missingKeys: readonly string[];
}

export interface AggregatingOptions {
	/** Give results and not states. */
	readonly final: boolean;
	readonly groupingSets?: readonly GroupingSet[];
	readonly maxThreads: number;
	/** `enable_memory_bound_merging_of_aggregation_results` */
	readonly memoryBoundMerging?: boolean;
	readonly inOrderOfBuckets?: boolean;
	/** Rows with the same key are in the same stream already. */
	readonly shuffled?: boolean;
	/** The streams of the input have about the same number of rows. */
	readonly evenInput?: boolean | undefined;
	/** For {@link AggregatingStep.applyOrder}. */
	readonly inputOrder?: SortDescription;
	readonly groupOrder?: SortDescription;
}

/** `GROUP BY`. */
export class AggregatingStep extends TransformStep {
	readonly name = "Aggregating";
	readonly params: AggregationParams;
	readonly options: AggregatingOptions;
	readonly groupingSets: readonly GroupingSet[];
	/** The input is sorted by these keys, so groups can be given before the end of the input. */
	#inputOrder: SortDescription;
	/** All keys, sorted ones first. */
	#groupOrder: SortDescription;
	#skipMerging = false;

	constructor(input: PlanStep, params: AggregationParams, options: AggregatingOptions, description = "") {
		super(input);
		this.params = params;
		this.options = options;
		this.groupingSets = options.groupingSets ?? [];
		this.#inputOrder = options.inputOrder ?? [];
		this.#groupOrder = options.groupOrder ?? [];
		this.description = description;
	}

	get traits() {
		return { ...NOTHING_KEPT, singleStream: this.options.inOrderOfBuckets ?? false };
	}

	get inOrder(): boolean {
		return this.#inputOrder.length > 0;
	}

	get memoryBoundMerging(): boolean {
		return Boolean(this.options.inOrderOfBuckets && this.options.memoryBoundMerging && this.inOrder);
	}

	/** Makes use of the order of the input, for `optimize_aggregation_in_order`. */
	applyOrder(inputOrder: SortDescription, groupOrder: SortDescription): void {
		this.#inputOrder = inputOrder;
		this.#groupOrder = groupOrder;
		this.changed();
	}

	/** The streams have different keys, for `allow_aggregate_partitions_independently`. */
	skipMerging(): void {
		this.#skipMerging = true;
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		const header = aggregatedHeader(input!.header, this.params, this.options.final);
		const output = this.derive(input!, this.groupingSets.length > 0 ? withGroupingSet(header) : header);
		if (!this.memoryBoundMerging) return output;
		return { ...output, sorted: { columns: this.#groupOrder, scope: "global" }, singleStream: true };
	}

	build([input]: readonly Operator[], context: QueryContext): Operator {
		const { params, options, groupingSets } = this;
		if (groupingSets.length > 0) return new GroupingSetsTransform(input!, this.header, params, options.final, groupingSets);
		const operator = new AggregatingTransform(input!, this.header, params, options.final, this.#inputOrder, this.#groupOrder);
		operator.context = context;
		return operator;
	}

	override describeActions(): string[] {
		const lines = explainAggregation(this.params);
		if (this.inOrder) lines.push(`Order: ${sortDescriptionText(this.#inputOrder)}`);
		lines.push(`Skip merging: ${this.#skipMerging ? 1 : 0}`);
		return lines;
	}

	override describeActionsJson(map: JsonMap): void {
		explainAggregationJson(this.params, map);
		if (this.inOrder) map.add("Order", sortDescriptionText(this.#inputOrder));
		map.add("Skip merging", this.#skipMerging);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		const model = input!.dropTotals().dropExtremes();
		const { maxThreads } = this.options;
		const { header } = this;
		const plain = this.groupingSets.length > 0 ? header.slice(1) : header;
		if (this.groupingSets.length > 0) {
			const sets = this.groupingSets.length;
			const headers = this.groupingSets.map(({ missingKeys }) => plain.filter(({ name }) => !missingKeys.includes(name)));
			const { streams } = model;
			for (let i = 0; i < streams; i++) model.add({ name: "Copy", inputs: 1, outputs: new Array(sets).fill(model.header) });
			for (let i = 0; i < sets * streams; i++) model.add({ name: "AggregatingTransform", inputs: 1, outputs: [headers[i % sets]!] });
			if (streams > 1) for (const own of headers) model.add({ name: "Resize", inputs: streams, outputs: [own] });
			for (let i = 0; i < sets; i++) model.add({ name: "ExpressionTransform", inputs: 1, outputs: [header] });
			model.streams = sets;
			model.header = header;
			return model.resize(maxThreads, true);
		}
		if (this.inOrder) {
			if (model.streams === 1) return model.simple("AggregatingInOrderTransform", plain).simple("FinalizeAggregatedTransform", plain);
			model.simple("AggregatingInOrderTransform", plain);
			if (this.#skipMerging) return model.simple("FinalizeAggregatedTransform", plain).resize(maxThreads);
			model.transform("FinishAggregatingInOrderTransform", 1, plain).resize(maxThreads).simple("MergingAggregatedBucketTransform", plain);
			if (this.memoryBoundMerging) model.transform("SortingAggregatedForMemoryBoundMergingTransform", 1, plain);
			return model;
		}
		if (model.streams > 1) {
			if (!this.#skipMerging && !this.options.shuffled && !this.options.evenInput) model.resize(model.streams, true, true);
			return model.simple("AggregatingTransform", plain).resize(this.options.inOrderOfBuckets ? 1 : maxThreads, true);
		}
		return model.simple("AggregatingTransform", plain).resize(this.options.inOrderOfBuckets ? 1 : maxThreads);
	}
}

/** Puts states of the same group together that were made elsewhere. */
export class MergingAggregatedStep extends TransformStep {
	readonly name = "MergingAggregated";
	readonly params: AggregationParams;
	readonly final: boolean;
	readonly maxThreads: number;

	/** Threads that put the parts of large results together which other servers give one after the other; 0 if they do not. */
	readonly #bucketThreads: number;

	constructor(
		input: PlanStep,
		params: AggregationParams,
		options: { final: boolean; maxThreads: number; bucketThreads?: number },
		description = "",
	) {
		super(input);
		this.params = { ...params, onlyMerge: true };
		this.final = options.final;
		this.maxThreads = options.maxThreads;
		this.#bucketThreads = options.bucketThreads ?? 0;
		this.description = description;
	}

	get traits() {
		return NOTHING_KEPT;
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		const output = this.derive(input!, aggregatedHeader(input!.header, this.params, this.final));
		return { ...output, distinct: this.params.keys };
	}

	build([input]: readonly Operator[]): Operator {
		return new MergingAggregatedTransform(input!, this.header, this.params, this.final);
	}

	override describeActions(): string[] {
		return explainAggregation(this.params);
	}

	override describeActionsJson(map: JsonMap): void {
		explainAggregationJson(this.params, map);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		const threads = this.#bucketThreads;
		if (threads === 0) return input!.resize(1).simple("MergingAggregatedTransform", this.header).resize(this.maxThreads);
		input!.transform("GroupingAggregatedTransform", 1).resize(threads).simple("MergingAggregatedBucketTransform", this.header);
		return (threads > 1 ? input!.transform("SortingAggregatedTransform", 1) : input!).resize(this.maxThreads);
	}
}

export interface TotalsHavingOptions {
	readonly aggregates: readonly AggregateDescription[];
	/** The first row of the input has the rows beyond `max_rows_to_group_by`. */
	readonly overflowRow: boolean;
	readonly mode: TotalsMode;
	/** `totals_auto_threshold` */
	readonly autoThreshold: number;
	/** Turns states into results. */
	readonly final: boolean;
	/** `HAVING`, or what comes after the aggregation. */
	readonly actions?: ActionsDag | undefined;
	/** Empty if there is no `HAVING`. */
	readonly filterColumn?: string;
	readonly removeFilter?: boolean;
}

export function totalsModeFrom(settings: Settings): TotalsMode {
	const mode = settings.string("totals_mode");
	if (mode === "before_having" || mode === "after_having_exclusive" || mode === "after_having_inclusive" || mode === "after_having_auto") {
		return mode;
	}
	throw new DbError("UNKNOWN_TOTALS_MODE", `Unexpected value of TotalsMode: '${mode}'`);
}

/** `WITH TOTALS`, and `HAVING` if there are totals. The input has states. */
export class TotalsHavingStep extends TransformStep {
	readonly name = "TotalsHaving";
	readonly options: TotalsHavingOptions;

	constructor(input: PlanStep, options: TotalsHavingOptions, description = "") {
		super(input);
		this.options = options;
		this.description = description;
	}

	get traits() {
		return { distinct: true, sorting: true, singleStream: true, streams: false, rows: !this.options.filterColumn };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		const { final, aggregates, actions, filterColumn = "", removeFilter = false } = this.options;
		let header = input!.header;
		if (final) {
			const results = new Map(aggregates.map((aggregate) => [aggregate.name, aggregate.function.resultType]));
			header = header.map((column): NameAndType => {
				const type = results.get(column.name);
				return type ? { name: column.name, type } : column;
			});
		}
		if (actions) {
			header = actions.resultHeader(header);
			if (removeFilter) header = filteredHeader(header, filterColumn, true);
		}
		return this.derive(input!, header);
	}

	build([input]: readonly Operator[]): Operator {
		return new TotalsHavingTransform(input!, this.header, this.options);
	}

	get #mode(): string {
		const { mode, autoThreshold } = this.options;
		return mode === "after_having_auto" ? `${mode} threshold ${autoThreshold.toFixed(6)}` : mode;
	}

	override describeActions(): string[] {
		const { filterColumn = "", removeFilter, actions } = this.options;
		const lines = [`Filter column: ${filterColumn}${removeFilter ? " (removed)" : ""}`, `Mode: ${this.#mode}`];
		if (actions) lines.push(...describeActions(actions, false));
		return lines;
	}

	override describeActionsJson(map: JsonMap): void {
		const { filterColumn = "", actions } = this.options;
		map.add("Mode", this.#mode);
		if (actions) map.add("Filter column", filterColumn).add("Expression", describeActionsJson(actions));
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		const model = input!.resize(1);
		model.add({ name: "TotalsHavingTransform", inputs: 1, outputs: [this.header, this.header] });
		model.header = this.header;
		model.totals = true;
		return model;
	}
}

/** What `ROLLUP` and `CUBE` have in common: they take the states of `GROUP BY` and add rows for fewer keys. */
abstract class SupergroupStep extends TransformStep {
	readonly params: AggregationParams;
	readonly final: boolean;

	constructor(input: PlanStep, params: AggregationParams, final: boolean, description = "") {
		super(input);
		this.params = { ...params, onlyMerge: true };
		this.final = final;
		this.description = description;
	}

	get traits() {
		return { ...NOTHING_KEPT, singleStream: true };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		const output = this.derive(input!, withGroupingSet(aggregatedHeader(input!.header, this.params, this.final)));
		return { ...output, distinct: this.params.keys };
	}

	protected model(input: PipelineModel, name: string): PipelineModel {
		return input.resize(1).simple(name, this.header, { totals: "ExpressionTransform" });
	}
}

export class RollupStep extends SupergroupStep {
	readonly name = "Rollup";

	build([input]: readonly Operator[]): Operator {
		return new RollupTransform(input!, this.header, this.params, this.final);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return this.model(input!, "RollupTransform");
	}
}

export class CubeStep extends SupergroupStep {
	readonly name = "Cube";

	build([input]: readonly Operator[]): Operator {
		return new CubeTransform(input!, this.header, this.params, this.final);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return this.model(input!, "CubeTransform");
	}
}
