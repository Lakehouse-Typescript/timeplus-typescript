import type { Header, NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { type ActionsDag, arrayJoinElement } from "../../interpreter/actions.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { describeActions, describeActionsJson } from "../explain-actions.ts";
import type { Operator } from "../operator.ts";
import { ArrayJoinTransform } from "../operators/array-join.ts";
import { ExpressionTransform, FilterTransform } from "../operators/expression.ts";
import { isSortingPreserved, keepsKeys } from "../optimizations/dag-tools.ts";
import type { PipelineModel } from "../pipeline-model.ts";
import type { JsonMap } from "../json-text.ts";
import type { PlanOutput, PlanStep } from "../plan.ts";
import { TransformStep } from "./step.ts";

/** Computes columns. */
export class ExpressionStep extends TransformStep {
	readonly name = "Expression";
	readonly actions: ActionsDag;

	constructor(input: PlanStep, actions: ActionsDag, description = "") {
		super(input);
		this.actions = actions;
		this.description = description;
	}

	get traits() {
		const expands = this.actions.hasArrayJoin;
		return { distinct: !expands, sorting: false, singleStream: false, streams: true, rows: !expands };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		const output = this.derive(input!, this.actions.resultHeader(input!.header));
		const sorting = input!.sorted && isSortingPreserved(this.actions, input!.header, input!.sorted.columns);
		const shuffling = input!.shuffledBy && keepsKeys(this.actions, input!.shuffledBy.columns);
		return { ...output, sorted: sorting ? input!.sorted : undefined, shuffledBy: shuffling ? input!.shuffledBy : undefined };
	}

	build([input]: readonly Operator[], _context: QueryContext): Operator {
		return new ExpressionTransform(input!, this.actions);
	}

	override describeActions(): string[] {
		return describeActions(this.actions);
	}

	override describeActionsJson(map: JsonMap): void {
		map.add("Expression", describeActionsJson(this.actions));
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.simple("ExpressionTransform", this.header);
	}
}

/** What a filter leaves of a header: the condition is gone or known to be 1. */
export function filteredHeader(header: Header, column: string, remove: boolean): Header {
	const position = header.findIndex(({ name }) => name === column);
	if (position < 0) throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Not found column ${column} in block`);
	if (remove) return header.filter((_, i) => i !== position);
	const condition = header[position]!;
	if (condition.constant) return header;
	return header.map((item, i): NameAndType => (i === position ? { ...item, constant: condition.type.columnOf([1]) } : item));
}

/** Computes columns and keeps the rows where one of them is not 0. */
export class FilterStep extends TransformStep {
	readonly name = "Filter";
	readonly actions: ActionsDag;
	readonly filterColumn: string;
	readonly removeFilter: boolean;

	constructor(input: PlanStep, actions: ActionsDag, filterColumn: string, removeFilter: boolean, description = "") {
		super(input);
		this.actions = actions;
		this.filterColumn = filterColumn;
		this.removeFilter = removeFilter;
		this.description = description;
	}

	get traits() {
		return { distinct: !this.actions.hasArrayJoin, sorting: false, singleStream: false, streams: true, rows: false };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		const { actions, filterColumn, removeFilter } = this;
		const { sorted, shuffledBy, header } = input!;
		const output = this.derive(input!, filteredHeader(actions.resultHeader(header), filterColumn, removeFilter));
		const sorting =
			sorted &&
			isSortingPreserved(actions, header, sorted.columns, removeFilter ? filterColumn : "") &&
			!(removeFilter && sorted.columns.some(({ name }) => name === filterColumn));
		const shuffling = shuffledBy && keepsKeys(actions, shuffledBy.columns);
		return { ...output, sorted: sorting ? sorted : undefined, shuffledBy: shuffling ? shuffledBy : undefined };
	}

	build([input]: readonly Operator[], _context: QueryContext): Operator {
		return new FilterTransform(input!, this.actions, this.filterColumn, this.removeFilter, this.streaming);
	}

	override describeActions(): string[] {
		return [`Filter column: ${this.filterColumn}${this.removeFilter ? " (removed)" : ""}`, ...describeActions(this.actions)];
	}

	override describeActionsJson(map: JsonMap): void {
		map.add("Filter Column", this.filterColumn);
		map.add("Removes Filter", this.removeFilter);
		map.add("Expression", describeActionsJson(this.actions));
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.simple("FilterTransform", this.header);
	}
}

/** `ARRAY JOIN`: a row for each element of the arrays, which have been computed under these names already. */
export class ArrayJoinStep extends TransformStep {
	readonly name = "ArrayJoin";
	readonly columns: readonly string[];
	/** Rows with empty arrays stay, with a default value. */
	readonly left: boolean;
	/** Shorter arrays are filled up, for `enable_unaligned_array_join`. */
	readonly unaligned: boolean;

	constructor(input: PlanStep, columns: readonly string[], options: { left: boolean; unaligned: boolean }, description = "ARRAY JOIN") {
		super(input);
		this.columns = columns;
		this.left = options.left;
		this.unaligned = options.unaligned;
		this.description = description;
		if (columns.length === 0) throw new DbError("LOGICAL_ERROR", "No arrays to join");
	}

	get traits() {
		return { distinct: false, sorting: false, singleStream: false, streams: true, rows: false };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		const header = input!.header.map((column): NameAndType => {
			if (!this.columns.includes(column.name)) return column;
			const type = arrayJoinElement(column.type);
			if (!type) throw new DbError("TYPE_MISMATCH", "ARRAY JOIN requires array or map argument");
			return { name: column.name, type };
		});
		const keys = input!.shuffledBy?.columns.some((name) => this.columns.includes(name));
		return { ...this.derive(input!, header), shuffledBy: keys ? undefined : input!.shuffledBy };
	}

	build([input]: readonly Operator[]): Operator {
		return new ArrayJoinTransform(input!, this.header, this.columns, this.left, this.unaligned);
	}

	override describeActions(): string[] {
		return [`${this.left ? "LEFT " : ""}ARRAY JOIN ${this.columns.join(", ")}`];
	}

	override describeActionsJson(map: JsonMap): void {
		map.add("Left", this.left).add("Columns", [...this.columns]);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.simple("ArrayJoinTransform", this.header);
	}
}
