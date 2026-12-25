import { LibcxxMap } from "../aggregates/hash-map-order.ts";
import { type Column, ColumnConst } from "../columns/index.ts";
import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { cloneNode, type Expression, type FunctionCall, type SelectQuery } from "../parser/ast.ts";
import { aliasOrColumnName, columnName } from "../parser/index.ts";
import type { AggregateDescription, WindowDescription } from "../processors/descriptions.ts";
import { constantCondition } from "../processors/filter.ts";
import { ColumnSet } from "../processors/sets.ts";
import { GROUPING_SET_COLUMN, type GroupingSet } from "../processors/steps/index.ts";
import { type DataType, isDecimal, isLowCardinality, isNullable, types } from "../types/index.ts";
import { ActionsDag, CompiledActions } from "./actions.ts";
import { ActionsChain, ArrayJoinChainStep, type ChainStep, ExpressionChainStep, JoinChainStep } from "./actions-chain.ts";
import { describeAggregates, describeWindows } from "./aggregate-calls.ts";
import type { QueryContext } from "./context.ts";
import { EMIT_VERSION_COLUMN, ExpressionBuilder, type ExpressionOptions } from "./expression.ts";
import type { GroupingInfo } from "./grouping.ts";
import { type RewriteContext, replacePositionalArguments } from "./rewrite/index.ts";
import { deltaColumn } from "./rewrite/walk.ts";
import type { PreparedSets } from "./set.ts";
import type { TableJoin } from "./table-join.ts";
import { walk } from "./tree.ts";

/** What a column is in no rows at all, if that is a constant. */
function constantWithoutRows(actions: ActionsDag, column: string, input: Header): Column | undefined {
	const given = new Map(input.map((element) => [element.name, element]));
	const header = actions.required.map((element) => given.get(element.name) ?? element);
	const compiled = new CompiledActions(actions, header);
	const result = compiled.runEmpty(header)?.[actions.outputs.findIndex(({ name }) => name === column)];
	return result instanceof ColumnConst ? result.data : undefined;
}

/** Conditions can be of these types: numbers, also as null. */
export function isCondition(type: DataType): boolean {
	if (isLowCardinality(type)) return isCondition(type.nested);
	if (isNullable(type)) return type.nested.id === "nothing" || isCondition(type.nested);
	return type.isNumber || type.id === "bool" || isDecimal(type);
}

/** What the analysis has to know about a query that has been rewritten. */
export interface AnalyzerInput {
	readonly select: SelectQuery;
	/** Columns that are read from the first table, or from the subquery in its place. */
	readonly sourceColumns: Header;
	/** The columns of the subquery, with those that are constant. */
	readonly sourceHeader: Header;
	/** The names of `ARRAY JOIN` with the arrays that they come from. */
	readonly arrayJoin: ReadonlyMap<string, string>;
	readonly join: TableJoin | undefined;
	readonly aggregates: readonly FunctionCall[];
	readonly windowFunctions: readonly FunctionCall[];
	/** Expressions with window functions in them. */
	readonly afterWindow: readonly FunctionCall[];
	/** The rows of the input have `_tp_delta`. */
	readonly changelogInput: boolean;
	/** Columns that the result has to have; empty if all are wanted. */
	readonly requiredResult: ReadonlySet<string>;
	/** Nobody will run the query, and the subqueries behind `IN` have not been looked at. */
	readonly onlyAnalyze?: boolean;
	/** The query is that of a view, and its parameters have no values yet. */
	readonly parameterizedView?: boolean;
}

/** Only for queries that never end. */
export interface StreamingAnalysis {
	/** `PARTITION BY` comes before the join and the watermark. */
	readonly partitionFirst: boolean;
	/** The aggregation gives `emit_version()` too. */
	readonly emitVersion: boolean;
	/** The aggregation gives `_tp_delta` too. */
	readonly changelogOutput: boolean;
	/** Columns that a session window needs. */
	readonly sessionColumns: readonly string[];
}

export interface FilterAnalysis {
	readonly actions: ActionsDag;
	readonly column: string;
	/** Nothing needs the column after the filter. */
	remove: boolean;
	/** The condition is the same for all rows. */
	readonly constant?: boolean | undefined;
}

/** The expressions that the steps of a query have to compute, in the order of the steps. */
export interface Analysis {
	prewhere?: FilterAnalysis;
	/** Columns that nobody needs after `PREWHERE`. */
	droppedAfterPrewhere: ReadonlySet<string>;
	partitionBy?: { readonly actions: ActionsDag; readonly keys: readonly string[]; readonly first: boolean };
	beforeArrayJoin?: ActionsDag;
	arrayJoin?: { readonly columns: ReadonlySet<string>; readonly left: boolean };
	beforeJoin?: ActionsDag;
	/** Brings columns of the left side to the types that the join needs. */
	convertBeforeJoin?: ActionsDag | undefined;
	where?: FilterAnalysis;
	shuffleBy?: { readonly actions: ActionsDag; readonly keys: readonly string[] };
	beforeAggregation?: ActionsDag;
	having?: FilterAnalysis;
	beforeWindow?: ActionsDag;
	beforeOrderBy: ActionsDag;
	beforeLimitBy?: ActionsDag;
	projection: ActionsDag;
	/** Columns of the list of the query before they get their last names; for `DISTINCT`. */
	selected: string[];
}

export interface AnalyzeOptions {
	/** Columns that `SAMPLE`, `FINAL` and row policies need after `PREWHERE`. */
	readonly neededAfterPrewhere?: readonly string[];
	/** Makes the converting actions of the left side of the join, given its columns. */
	readonly convertLeft?: (left: Header) => ActionsDag | undefined;
	readonly streaming?: StreamingAnalysis | undefined;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const groupingSetColumn: NameAndType = { name: GROUPING_SET_COLUMN, type: types.uint64 };

/** What comes out of a step, with the columns that are known to be the same for all rows. */
function resultWithConstants(input: Header, step: ChainStep): Header {
	if (!(step instanceof ExpressionChainStep)) return step.result;
	const { actions } = step;
	return actions.outputs.map((node) => ({ name: node.name, type: node.type, constant: actions.constantOf(node, input) }));
}

/** Works out what each step of a query computes. Needs all subqueries to be known, but runs nothing. */
export class QueryAnalyzer {
	readonly input: AnalyzerInput;
	readonly context: QueryContext;
	readonly sets: PreparedSets;
	readonly aggregates: AggregateDescription[];
	readonly keys: NameAndType[] = [];
	readonly groupByKind: GroupingInfo["kind"] = "ordinary";
	/** Positions of keys, by grouping set; one for all keys if there are none. */
	readonly #setKeys: number[][] = [];
	#hasAggregation: boolean;
	#windows: WindowDescription[] = [];
	readonly #afterArrayJoin: Header;
	readonly #afterJoin: Header;
	#aggregated: NameAndType[] = [];

	constructor(input: AnalyzerInput, context: QueryContext, sets: PreparedSets, rewriteContext: RewriteContext) {
		this.input = input;
		this.context = context;
		this.sets = sets;
		const { select } = input;
		if (context.settings.bool("enable_positional_arguments")) replacePositionalArguments(select, rewriteContext);

		let dag = new ActionsDag(context, input.sourceColumns);
		[dag, this.#afterArrayJoin] = this.#joinArrays(dag);
		[dag, this.#afterJoin] = this.#joinTables(dag);
		this.aggregates = describeAggregates(input.aggregates, dag, this.#typesOnly, input.changelogInput);
		this.#hasAggregation = this.aggregates.length > 0 || select.groupBy !== undefined || select.groupingSets !== undefined;
		if (!this.#hasAggregation) {
			this.#aggregated = dag.outputs.map(({ name, type }) => ({ name, type }));
			return;
		}
		if (select.withRollup) this.groupByKind = "rollup";
		else if (select.withCube) this.groupByKind = "cube";
		else if ((select.groupingSets?.length ?? 0) > 1) this.groupByKind = "grouping_sets";
		if (this.usesGroupingSetKey && (select.groupBy || select.groupingSets)) this.#aggregated.push(groupingSetColumn);
		if (select.groupingSets) for (const set of select.groupingSets) this.#addKeys([...set], dag);
		else if (select.groupBy) this.#addKeys(select.groupBy, dag);
		if ((select.groupBy ?? select.groupingSets)?.length === 0) {
			delete select.groupBy;
			delete select.groupingSets;
			this.#hasAggregation = this.aggregates.length > 0;
		}
		for (const { name, function: call } of this.aggregates) this.#aggregated.push({ name, type: call.resultType });
	}

	get hasAggregation(): boolean {
		return this.#hasAggregation;
	}

	get hasWindows(): boolean {
		return this.input.windowFunctions.length > 0;
	}

	/** The windows of the query in the order of their names. There after {@link analyze}. */
	get windows(): readonly WindowDescription[] {
		return this.#windows;
	}

	/** Rows have the number of the grouping set that they belong to. */
	get usesGroupingSetKey(): boolean {
		return this.groupByKind !== "ordinary";
	}

	get groupingSets(): GroupingSet[] {
		if (this.groupByKind !== "grouping_sets") return [];
		const names = this.keys.map(({ name }) => name);
		return this.#setKeys.map((positions) => ({
			usedKeys: positions.map((position) => names[position]!),
			missingKeys: names.filter((_, position) => !positions.includes(position)),
		}));
	}

	get #options(): ExpressionOptions {
		const { sourceColumns, onlyAnalyze = false, parameterizedView = false } = this.input;
		const grouping = { kind: this.groupByKind, keys: this.keys.map(({ name }) => name), sets: this.#setKeys };
		return { sourceColumns, sets: this.sets, grouping, noSubqueries: onlyAnalyze, parameterizedView };
	}

	/** For finding out types: `IN` does not make sets. */
	get #typesOnly(): ExpressionOptions {
		return { ...this.#options, sets: undefined };
	}

	#visit(list: Expression[], dag: ActionsDag, options: ExpressionOptions = this.#options): void {
		new ExpressionBuilder(dag, options).visitAll(list);
	}

	#visitOne(node: Expression, dag: ActionsDag, options: ExpressionOptions = this.#options): void {
		new ExpressionBuilder(dag, options).visit(node);
	}

	get #arrayJoinClause(): { left: boolean; expressions: Expression[] } | undefined {
		return this.input.select.from?.find((element) => element.kind === "array_join");
	}

	/** Gives the arrays of `ARRAY JOIN` the names of the results. */
	#nameArrays(dag: ActionsDag): Set<string> {
		const columns = new Set<string>();
		for (const [result, source] of this.input.arrayJoin) {
			if (result !== source) dag.outputs.push(dag.addAlias(dag.get(source), result));
			columns.add(result);
		}
		return columns;
	}

	#joinArrays(dag: ActionsDag): [ActionsDag, Header] {
		const { sourceColumns } = this.input;
		const clause = this.#arrayJoinClause;
		if (!clause) return [dag, sourceColumns];
		this.#visit(clause.expressions, dag, this.#typesOnly);
		const columns = this.#nameArrays(dag);
		const joined = new ArrayJoinChainStep(columns, dag.outputs).result;
		const added = joined.filter(({ name }) => columns.has(name)).map(({ name, type }) => ({ name, type }));
		return [new ActionsDag(this.context, joined), [...added, ...sourceColumns.filter(({ name }) => !columns.has(name))]];
	}

	#joinTables(dag: ActionsDag): [ActionsDag, Header] {
		const { join } = this.input;
		if (!join) return [dag, this.#afterArrayJoin];
		this.#visit(join.leftExpressions, dag, this.#typesOnly);
		const left = dag.outputs.map(({ name, type }) => ({ name, type }));
		return [new ActionsDag(this.context, join.resultColumns(left, true)), join.resultColumns(this.#afterArrayJoin, false)];
	}

	/** Takes over the keys of `GROUP BY` or of one grouping set, except constant ones, which are dropped from the query as well. */
	#addKeys(list: Expression[], dag: ActionsDag): void {
		const { select } = this.input;
		const positions: number[] = [];
		// A part of the query of another server keeps them, since that server counts on all keys.
		const { stage, settings } = this.context;
		const dropsConstants = stage === undefined || settings.number("distributed_group_by_no_merge") > 0;
		for (let i = 0; i < list.length; i++) {
			const node = list[i]!;
			this.#visitOne(node, dag, this.#typesOnly);
			const name = columnName(node);
			const found = dag.find(name);
			if (!found) throw new DbError("UNKNOWN_IDENTIFIER", `Unknown identifier (in GROUP BY): ${name}`);
			if (found.constant && dropsConstants) {
				select.hasConstantKeys = true;
				// Without a key and without aggregate functions there would be no aggregation.
				if (this.aggregates.length > 0 || list.length > 1) {
					const last = list.pop()!;
					if (i < list.length) list[i] = last;
					i--;
					continue;
				}
			}
			let position = this.keys.findIndex((key) => key.name === name);
			if (position < 0) {
				position = this.keys.length;
				const key = { name, type: found.type };
				this.keys.push(key);
				this.#aggregated.push(key);
			} else if (!select.groupingSets) continue;
			positions.push(position);
		}
		this.#setKeys.push(positions);
	}

	/** Goes through the steps of the query and gives the expressions of each, without what no later step needs. */
	analyze(options: AnalyzeOptions = {}): Analysis {
		const { select } = this.input;
		const { streaming } = options;
		const chain = new ActionsChain(this.context);
		const result: Partial<Mutable<Analysis>> = { droppedAfterPrewhere: new Set() };
		let prewhereStep: ExpressionChainStep | undefined;
		const filters: { filter: FilterAnalysis; step: ExpressionChainStep }[] = [];
		const finalize = (): void => {
			chain.finalize();
			if (prewhereStep) {
				const prewhere = result.prewhere!;
				prewhere.actions.projectsInput = false;
				prewhere.remove = prewhereStep.requiredOutput.get(prewhere.column)!;
				const dropped = [...prewhereStep.requiredOutput].filter(([name, isUnneeded]) => isUnneeded && name !== prewhere.column);
				result.droppedAfterPrewhere = new Set(dropped.map(([name]) => name));
				prewhereStep = undefined;
			}
			for (const { filter, step } of filters.splice(0)) filter.remove = step.requiredOutput.get(filter.column)!;
			chain.clear();
		};

		if (streaming?.partitionFirst) this.#appendPartitionBy(chain, result, true);
		if (select.prewhere) {
			result.prewhere = this.#appendPrewhere(chain, select.prewhere, options.neededAfterPrewhere ?? []);
			prewhereStep = chain.steps[0] as ExpressionChainStep;
		}
		this.#appendArrayJoin(chain, result);
		this.#appendJoin(chain, result, options);
		if (select.where) {
			const step = chain.lastStep(this.#afterJoin);
			result.where = this.#appendFilter(step, select.where, "WHERE", chain.steps.at(-2)?.result ?? this.input.sourceHeader);
			filters.push({ filter: result.where, step });
			chain.addStep();
		}
		if (!streaming?.partitionFirst) this.#appendPartitionBy(chain, result, false);
		if (select.shuffleBy) {
			const actions = this.#appendKeys(chain.lastStep(this.#afterJoin), select.shuffleBy);
			result.shuffleBy = { actions, keys: select.shuffleBy.map(columnName) };
			chain.addStep();
		}
		if (this.#hasAggregation) {
			const step = chain.lastStep(this.#afterJoin);
			for (const list of select.groupingSets ?? [select.groupBy ?? []]) this.#appendKeys(step, list);
			for (const { arguments: args } of this.aggregates) for (const name of args) step.require(name);
			for (const node of this.input.aggregates) for (const arg of node.args) this.#visitOne(arg, step.actions);
			for (const name of streaming?.sessionColumns ?? []) step.require(name);
			result.beforeAggregation = step.actions;
			finalize();
			if (streaming?.emitVersion) this.#aggregated.push({ name: EMIT_VERSION_COLUMN, type: types.int64 });
			if (streaming?.changelogOutput) this.#aggregated.push({ name: deltaColumn, type: types.int8 });
			if (select.having) {
				const filterStep = chain.lastStep(this.#aggregated);
				result.having = this.#appendFilter(filterStep, select.having, "HAVING");
				filters.push({ filter: result.having, step: filterStep });
				chain.addStep();
			}
		}
		this.#appendSelect(chain);
		if (this.hasWindows) this.#appendWindows(chain, result, finalize);
		// The order is that of a hash map.
		const selected = new LibcxxMap<true>();
		for (const name of chain.last.requiredOutput.keys()) selected.add(name, true);
		result.selected = Array.from(selected.entries(), ([name]) => name as string);
		this.#appendOrderBy(chain, result);
		this.#appendLimitBy(chain, result);
		result.projection = this.#appendProjection(chain);
		finalize();
		// Only what the condition needs and what comes later goes through a filter.
		if (result.where) result.where.actions.projectsInput = true;
		if (result.having) result.having.actions.projectsInput = true;
		if (result.prewhere?.actions.hasArrayJoin) throw new DbError("ILLEGAL_PREWHERE", "PREWHERE cannot contain ARRAY JOIN action");
		return result as Analysis;
	}

	/** Adds expressions that later steps name by their columns. */
	#appendKeys(step: ExpressionChainStep, list: readonly Expression[]): ActionsDag {
		for (const node of list) {
			step.require(columnName(node));
			this.#visitOne(node, step.actions);
		}
		return step.actions;
	}

	/**
	 * The value of a condition that does not depend on the row, given the columns that come to it. Behind a join or `ARRAY JOIN` these are
	 * no constants, and a call that is wrong for any other value than the constant is an error then.
	 */
	#constantCondition(actions: ActionsDag, column: string, input: Header): boolean | undefined {
		if (!this.context.settings.bool("enable_early_constant_folding")) return undefined;
		if (actions.nodes.some((node) => node.function?.foldable === false)) return undefined;
		// Proton tries it with empty columns, which these types do not have.
		if (input.some(({ type, constant }) => !constant && ["function", "nothing", "set"].includes(type.id))) return undefined;
		const constant = this.#needsRun(actions, input) ? constantWithoutRows(actions, column, input) : actions.constantOf(column, input);
		if (!constant || constant instanceof ColumnSet) return undefined;
		return constantCondition(new ColumnConst(constant, 1));
	}

	/** Whether a condition can fail that does not fail for the constants of the table, or be constant though its arguments are not. */
	#needsRun(actions: ActionsDag, input: Header): boolean {
		const { sourceHeader } = this.input;
		if (input !== sourceHeader && sourceHeader.some(({ constant }) => constant)) return true;
		return actions.nodes.some(({ function: called, children }) => called?.name === "if" && children[1] === children[2]);
	}

	#appendFilter(step: ExpressionChainStep, node: Expression, clause: "PREWHERE" | "WHERE" | "HAVING", input: Header = []): FilterAnalysis {
		const { actions } = step;
		this.#visitOne(node, actions);
		const column = columnName(node);
		step.require(column);
		const { type } = actions.get(column);
		if (clause !== "HAVING" && !isCondition(type)) {
			throw new DbError("ILLEGAL_TYPE_OF_COLUMN_FOR_FILTER", `Invalid type for filter in ${clause}: ${type.name}`);
		}
		return { actions, column, remove: false, constant: this.#constantCondition(actions, column, input) };
	}

	#appendPrewhere(chain: ActionsChain, node: Expression, neededLater: readonly string[]): FilterAnalysis {
		const { sourceColumns } = this.input;
		const firstNames = chain.steps[0]?.required.map(({ name }) => name) ?? [];
		const step = chain.lastStep(sourceColumns);
		const filter = this.#appendFilter(step, node, "PREWHERE", this.input.sourceHeader);
		const { actions, column } = filter;

		const alone = new ActionsDag(this.context, sourceColumns);
		this.#visitOne(node, alone);
		alone.keepOutputs([column]);
		alone.removeUnused(false, false);
		const required = new Set([...alone.requiredNames, ...firstNames]);
		for (const name of neededLater) if (required.has(name)) step.require(name);
		// The order is that of a hash set.
		const names = new LibcxxMap<true>();
		for (const name of actions.names) if (!names.get(name)) names.add(name, true);
		const unused = new Set(sourceColumns.map(({ name }) => name).filter((name) => !required.has(name)));
		actions.keepOutputs(Array.from(names.entries(), ([name]) => name as string).filter((name) => !unused.has(name)));
		actions.removeUnused();

		// Columns that the condition does not need are read next to its result.
		const inputs = new Set(actions.requiredNames);
		const others = sourceColumns.filter(({ name }) => !inputs.has(name));
		const next = new ExpressionChainStep(new ActionsDag(this.context, [...step.result, ...others]));
		next.additionalInput = new Set(others.map(({ name }) => name));
		chain.steps.push(next);
		chain.addStep();
		return filter;
	}

	#appendArrayJoin(chain: ActionsChain, result: Partial<Mutable<Analysis>>): void {
		const clause = this.#arrayJoinClause;
		if (!clause) return;
		const step = chain.lastStep(this.input.sourceColumns);
		this.#visit(clause.expressions, step.actions);
		const columns = this.#nameArrays(step.actions);
		result.beforeArrayJoin = step.actions;
		result.arrayJoin = { columns, left: clause.left };
		chain.steps.push(new ArrayJoinChainStep(columns, step.result));
		chain.addStep();
	}

	#appendJoin(chain: ActionsChain, result: Partial<Mutable<Analysis>>, { convertLeft }: AnalyzeOptions): void {
		const { join } = this.input;
		if (!join) return;
		const step = chain.lastStep(this.#afterArrayJoin);
		this.#visit(join.leftExpressions, step.actions);
		result.beforeJoin = step.actions;
		const converting = convertLeft?.(step.result);
		if (converting) {
			result.convertBeforeJoin = converting;
			chain.steps.push(new ExpressionChainStep(converting));
			chain.addStep();
		}
		chain.steps.push(new JoinChainStep(join, chain.last.result));
		chain.addStep();
		chain.addStep();
	}

	#appendPartitionBy(chain: ActionsChain, result: Partial<Mutable<Analysis>>, first: boolean): void {
		const { partitionBy } = this.input.select;
		if (!partitionBy) return;
		try {
			const actions = this.#appendKeys(chain.lastStep(first ? this.input.sourceColumns : this.#afterJoin), partitionBy);
			result.partitionBy = { actions, keys: partitionBy.map(columnName), first };
		} catch (error) {
			if (first && error instanceof DbError && error.codeName === "UNKNOWN_IDENTIFIER") error.addMessage("while pre-partition before join");
			throw error;
		}
		chain.addStep();
	}

	#appendSelect(chain: ActionsChain): void {
		const { select } = this.input.select;
		const step = chain.lastStep(this.#aggregated);
		this.#visit(select, step.actions);
		for (const node of select) {
			const isLater = node.kind === "function" && (node.window || node.windowName !== undefined || node.afterWindow);
			if (!isLater) step.require(columnName(node));
		}
	}

	#appendWindows(chain: ActionsChain, result: Partial<Mutable<Analysis>>, finalize: () => void): void {
		const { select, windowFunctions, afterWindow, changelogInput } = this.input;
		const step = chain.lastStep(this.#aggregated);
		const { actions } = step;
		const plain = (): Header => actions.outputs.map(({ name, type }) => ({ name, type }));
		this.#windows = describeWindows(select.windows ?? [], windowFunctions, this.#aggregated, actions, this.#typesOnly, changelogInput);
		for (const { definition } of select.windows ?? []) {
			for (const node of definition.partitionBy ?? []) this.#visitOne(node, actions, this.#typesOnly);
			for (const { expression } of definition.orderBy ?? []) this.#visitOne(expression, actions, this.#typesOnly);
		}
		for (const node of windowFunctions) for (const arg of node.args) step.require(columnName(arg));
		for (const { fullSort } of this.#windows) for (const { name } of fullSort) step.require(name);
		const columns = [...plain()];
		for (const { functions } of this.#windows)
			for (const { name, function: call } of functions) columns.push({ name, type: call.resultType });
		result.beforeWindow = actions;
		finalize();

		const last = chain.lastStep(columns);
		const options = { ...this.#options, noSubqueries: true, withWindowFunctions: true };
		for (const node of afterWindow) this.#visitOne(cloneNode(node), last.actions, options);
		for (const node of select.select) last.require(columnName(node));
	}

	#appendOrderBy(chain: ActionsChain, result: Partial<Mutable<Analysis>>): void {
		const { select, orderBy, interpolate } = this.input.select;
		if (!orderBy) {
			result.beforeOrderBy = chain.lastActions;
			chain.addStep();
			return;
		}
		const step = chain.lastStep(this.#aggregated);
		for (const { expression, withFill } of orderBy) {
			this.#visitOne(expression, step.actions);
			for (const node of [withFill?.from, withFill?.to, withFill?.step, withFill?.staleness]) {
				if (node) this.#visitOne(node, step.actions);
			}
		}
		for (const { expression } of orderBy) step.require(columnName(expression));
		const selected = new Set(select.map(aliasOrColumnName));
		for (const { expression } of interpolate ?? []) {
			walk(expression, (node) => {
				if (node.kind === "identifier" && !selected.has(columnName(node))) step.require(columnName(node));
			});
		}
		result.beforeOrderBy = step.actions;
		// The rows that are filled in have other values.
		chain.addStep(orderBy.some(({ withFill }) => withFill) ? new Set(step.actions.names) : undefined);
	}

	#appendLimitBy(chain: ActionsChain, result: Partial<Mutable<Analysis>>): void {
		const { limitBy, orderBy } = this.input.select;
		if (!limitBy) return;
		const step = chain.lastStep(this.#aggregated);
		this.#visit(limitBy.by, step.actions);
		for (const { name } of this.#aggregated) step.require(name);
		for (const { expression } of orderBy ?? []) step.require(columnName(expression));
		for (const node of limitBy.by) step.require(columnName(node));
		result.beforeLimitBy = step.actions;
		chain.addStep();
	}

	/** Gives the columns of the result their names. */
	#appendProjection(chain: ActionsChain): ActionsDag {
		const { select, requiredResult } = this.input;
		const step = chain.lastStep(this.#aggregated);
		const builder = new ExpressionBuilder(step.actions);
		const names: [name: string, alias: string][] = [];
		for (const node of select.select) {
			const result = aliasOrColumnName(node);
			if (requiredResult.size > 0 && !requiredResult.has(result)) continue;
			names.push([builder.nameOf(node), result]);
			step.require(result);
		}
		step.actions.project(names);
		step.actions.checkNames(() => chain.steps.slice(0, -1).reduce(resultWithConstants, this.input.sourceHeader));
		return step.actions;
	}
}
