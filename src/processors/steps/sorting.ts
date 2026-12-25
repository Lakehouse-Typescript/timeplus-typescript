import type { Header, NameAndType } from "../../common/block.ts";
import type { Settings } from "../../common/settings.ts";
import type { ActionsDag } from "../../interpreter/actions.ts";
import type { SizeLimits, SortDescription, WindowDescription } from "../descriptions.ts";
import type { JsonMap } from "../json-text.ts";
import type { Operator } from "../operator.ts";
import { ColumnsTransform } from "../operators/columns.ts";
import { FillingTransform } from "../operators/filling.ts";
import { MergingSortedOperator } from "../operators/merging.ts";
import { SortingTransform } from "../operators/sorting.ts";
import { UnionOperator } from "../operators/union.ts";
import { WindowTransform } from "../operators/window.ts";
import type { PipelineModel } from "../pipeline-model.ts";
import type { PlanOutput, PlanStep } from "../plan.ts";
import { hasSortPrefix, sortDescriptionJson, sortDescriptionText } from "../sort-description.ts";
import { checkWindow } from "../window/frame.ts";
import { describeList, TransformStep } from "./step.ts";

export interface SortingSettings {
	readonly maxBlockSize: number;
	/** `max_rows_to_sort` and so on. */
	readonly limits: SizeLimits;
	/** `optimize_sorting_by_input_stream_properties` */
	readonly useInputOrder: boolean;
	/** `max_bytes_before_remerge_sort` */
	readonly remergeFrom: number;
	/** `remerge_sort_lowered_memory_bytes_ratio` */
	readonly remergeRatio: number;
	/** `max_bytes_before_external_sort`; 0 is no limit. */
	readonly externalFrom: number;
}

export function sortingSettings(settings: Settings): SortingSettings {
	return {
		maxBlockSize: settings.number("max_block_size"),
		limits: {
			maxRows: settings.number("max_rows_to_sort"),
			maxBytes: settings.number("max_bytes_to_sort"),
			overflow: settings.string("sort_overflow_mode") === "break" ? "break" : "throw",
		},
		useInputOrder: settings.bool("optimize_sorting_by_input_stream_properties"),
		remergeFrom: settings.number("max_bytes_before_remerge_sort"),
		remergeRatio: settings.number("remerge_sort_lowered_memory_bytes_ratio"),
		externalFrom: settings.number("max_bytes_before_external_sort"),
	};
}

/** A filter that was moved below a sort can give its condition twice, of which the sort passes on the first. */
function withoutRepeats(header: Header): Header {
	const names = new Set(header.map(({ name }) => name));
	return names.size === header.length ? header : [...names].map((name) => header.find((column) => column.name === name)!);
}

/** `ORDER BY`. */
export class SortingStep extends TransformStep {
	readonly name = "Sorting";
	readonly order: SortDescription;
	readonly settings: SortingSettings;
	/** What the input is sorted by already, if the step only has to do the rest. */
	#prefix: SortDescription = [];
	/** `full`: sorts all rows. `finish`: input is sorted by {@link prefix}. `merge`: each stream of the input is sorted already. */
	#kind: "full" | "finish" | "merge" = "full";
	#limit: number;
	/** The rows come from a table of the same SELECT that has a sorting key, and only some of them were left out. */
	readsTable = false;

	/** `limit` is the number of rows that are needed at most; 0 means all. */
	constructor(input: PlanStep, order: SortDescription, limit: number, settings: SortingSettings, description = "") {
		super(input);
		this.order = order;
		this.settings = settings;
		this.#limit = limit;
		this.description = description;
	}

	/** For an input whose rows are sorted by `prefix`, which is the beginning of `order`. */
	static finish(
		input: PlanStep,
		prefix: SortDescription,
		order: SortDescription,
		limit: number,
		settings: SortingSettings,
		description = "",
	): SortingStep {
		const step = new SortingStep(input, order, limit, settings, description);
		step.convertToFinish(prefix);
		return step;
	}

	/** For an input that is sorted by `order` within each stream. */
	static merge(input: PlanStep, order: SortDescription, limit: number, settings: SortingSettings, description = ""): SortingStep {
		const step = new SortingStep(input, order, limit, settings, description);
		step.#kind = "merge";
		return step;
	}

	get kind(): "full" | "finish" | "merge" {
		return this.#kind;
	}

	get limit(): number {
		return this.#limit;
	}

	get prefix(): SortDescription {
		return this.#prefix;
	}

	/** Lowers the number of rows that are needed. */
	updateLimit(limit: number): void {
		if (limit !== 0 && (this.#limit === 0 || limit < this.#limit)) this.#limit = limit;
	}

	convertToFinish(prefix: SortDescription): void {
		this.#kind = "finish";
		this.#prefix = prefix;
	}

	get traits() {
		return { distinct: true, sorting: false, singleStream: true, streams: false, rows: this.#limit === 0 };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		return { ...this.derive(input!, withoutRepeats(input!.header)), sorted: { columns: this.order, scope: "global" } };
	}

	/** How much of the order the input has. */
	get #inputOrder(): "none" | "chunk" | "stream" | "global" {
		const { sorted } = this.input.output;
		return this.settings.useInputOrder && sorted && hasSortPrefix(sorted.columns, this.order) ? sorted.scope : "none";
	}

	build([input]: readonly Operator[]): Operator {
		const sorted = this.#sorted(input!);
		return sorted.header.length > this.header.length ? new ColumnsTransform(sorted, this.header) : sorted;
	}

	#sorted(input: Operator): Operator {
		if (this.#kind !== "finish" && this.#inputOrder === "global") return input;
		if (this.#kind === "finish") {
			const several = input instanceof UnionOperator && input.inputs.length > 1;
			const sorted = several ? new MergingSortedOperator(input.header, input.inputs, this.#prefix, this.settings.maxBlockSize) : input;
			if (this.#prefix.length >= this.order.length) return sorted;
			return new SortingTransform(sorted, this.order, this.#prefix, this.#limit, this.settings);
		}
		// Streams that are sorted come one after the other here, so that they are sorted runs like any others.
		const isMerge = this.#kind === "merge" || this.#inputOrder === "stream";
		const settings = isMerge ? { ...this.settings, limits: { ...this.settings.limits, maxRows: 0, maxBytes: 0 } } : this.settings;
		return new SortingTransform(input, this.order, [], this.#limit, settings);
	}

	override describeActions(): string[] {
		const lines =
			this.#prefix.length > 0
				? [`Prefix sort description: ${sortDescriptionText(this.#prefix)}`, `Result sort description: ${sortDescriptionText(this.order)}`]
				: [`Sort description: ${sortDescriptionText(this.order)}`];
		if (this.#limit !== 0) lines.push(`Limit ${this.#limit}`);
		return lines;
	}

	override describeActionsJson(map: JsonMap): void {
		if (this.#prefix.length > 0) {
			map.add("Prefix Sort Description", sortDescriptionJson(this.#prefix));
			map.add("Result Sort Description", sortDescriptionJson(this.order));
		} else map.add("Sort Description", sortDescriptionJson(this.order));
		if (this.#limit !== 0) map.add("Limit", this.#limit);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		const model = input!;
		const main = { totals: false, extremes: false } as const;
		const merge = (): PipelineModel => (model.streams > 1 ? model.transform("MergingSortedTransform", 1) : model);
		if (this.#kind === "merge") return merge();
		if (this.#kind === "finish") {
			merge();
			if (this.#prefix.length >= this.order.length) return model;
			return model.simple("PartialSortingTransform", this.header, main).simple("FinishSortingTransform");
		}
		const known = this.#inputOrder;
		if (known === "global") return model;
		if (known === "stream") return merge();
		if (known !== "chunk" || this.#limit !== 0) {
			model.simple("PartialSortingTransform", this.header, main).simple("LimitsCheckingTransform", this.header, main);
		}
		model.simple("MergeSortingTransform", this.header, { totals: false });
		return merge();
	}
}

/** Expressions of `INTERPOLATE`. */
export interface InterpolateDescription {
	readonly actions: ActionsDag;
	/** For each input of the actions: the column of the row before that it takes its value from. */
	readonly inputs: ReadonlyMap<string, string>;
	/** For each output of the actions, in order: the column that it goes to. */
	readonly outputs: readonly string[];
}

/** `ORDER BY … WITH FILL` */
export class FillingStep extends TransformStep {
	readonly name = "Filling";
	/** All of `ORDER BY`. */
	readonly order: SortDescription;
	/** The columns with `WITH FILL`. */
	readonly fill: SortDescription;
	readonly interpolate: InterpolateDescription | undefined;
	/** `use_with_fill_by_sorting_prefix` */
	readonly bySortingPrefix: boolean;

	constructor(
		input: PlanStep,
		order: SortDescription,
		fill: SortDescription,
		options: { interpolate?: InterpolateDescription | undefined; bySortingPrefix: boolean },
		description = "",
	) {
		super(input);
		this.order = order;
		this.fill = fill;
		this.interpolate = options.interpolate;
		this.bySortingPrefix = options.bySortingPrefix;
		this.description = description;
	}

	get traits() {
		return { distinct: false, sorting: true, singleStream: true, streams: true, rows: false };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		const keys = new Set(this.order.map(({ name }) => name));
		const header = input!.header.map(
			(column): NameAndType => (column.constant && !keys.has(column.name) ? { name: column.name, type: column.type } : column),
		);
		return this.derive(input!, header);
	}

	build([input]: readonly Operator[]): Operator {
		return new FillingTransform(input!, this.header, this.order, this.fill, this.interpolate, this.bySortingPrefix);
	}

	override describeActions(): string[] {
		return [sortDescriptionText(this.order)];
	}

	override describeActionsJson(map: JsonMap): void {
		map.add("Sort Description", sortDescriptionJson(this.order));
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.simple("FillingTransform", this.header, { totals: "FillingNoopTransform" });
	}
}

/** Window functions of one window. The input is sorted by the window already. */
export class WindowStep extends TransformStep {
	readonly name = "Window";
	readonly window: WindowDescription;

	constructor(input: PlanStep, window: WindowDescription, description = "") {
		super(input);
		checkWindow(window);
		this.window = window;
		this.description = description;
	}

	get traits() {
		return { distinct: true, sorting: true, singleStream: false, streams: true, rows: true };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		const added = this.window.functions.map((call): NameAndType => ({ name: call.name, type: call.function.resultType }));
		return this.derive(input!, [...input!.header, ...added]);
	}

	build([input]: readonly Operator[]): Operator {
		return new WindowTransform(input!, this.header, this.window);
	}

	override describeActions(): string[] {
		const { partitionBy, orderBy, functions } = this.window;
		const parts: string[] = [];
		if (partitionBy.length > 0) parts.push(`PARTITION BY ${partitionBy.map(({ name }) => name).join(", ")}`);
		if (orderBy.length > 0) parts.push(`ORDER BY ${sortDescriptionText(orderBy)}`);
		return [
			`Window: (${parts.join(" ")})`,
			...describeList(
				"Functions: ",
				functions.map(({ name }) => name),
			),
		];
	}

	override describeActionsJson(map: JsonMap): void {
		const { partitionBy, orderBy, functions } = this.window;
		const names = (list: readonly { name: string }[]): string[] => list.map(({ name }) => name);
		if (partitionBy.length > 0) map.add("Partition By", names(partitionBy));
		if (orderBy.length > 0) map.add("Sort Description", sortDescriptionJson(orderBy));
		map.add("Functions", names(functions));
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.resize(1).simple("WindowTransform", this.header);
	}
}
