import type { Header } from "../common/block.ts";
import type { SelectQuery, SelectUnion } from "../parser/ast.ts";
import type { PlanStep } from "../processors/plan.ts";
import type { StorageSemantic } from "../storage/table.ts";
import type { QueryContext } from "./context.ts";
import { SelectInterpreter } from "./select.ts";
import { IntersectInterpreter, UnionInterpreter } from "./union.ts";

/**
 * How far a query is computed. Servers compute parts of the queries of others up to a stage: only the columns that are read,
 * states of aggregate functions, or all but the last `LIMIT`.
 */
export const stages = ["fetch_columns", "with_mergeable_state", "complete", "after_aggregation", "after_aggregation_and_limit"] as const;
export type Stage = (typeof stages)[number];

export const isAfter = (stage: Stage, other: Stage): boolean => stages.indexOf(stage) > stages.indexOf(other);

export interface SelectOptions {
	readonly depth: number;
	readonly isSubquery: boolean;
	/** Nobody will run the query: only its columns are wanted, or its plan with nothing to read. */
	readonly onlyAnalyze: boolean;
	readonly stage: Stage;
	/** Show columns of `*` that are normally hidden. */
	readonly withAllColumns: boolean;
	/** Columns with the same name are given just once. */
	readonly removeDuplicates: boolean;
	readonly ignoreAlias: boolean;
	readonly ignoreOptimizations: boolean;
	readonly ignoreLimits: boolean;
	readonly ignoreQuota: boolean;
	readonly isExplain: boolean;
	/** `{name:type}` may have no value. */
	readonly parameterizedView: boolean;
	/** The settings `limit` and `offset` are taken care of. */
	readonly limitSettingsDone: boolean;
	/** The tree may be changed. */
	readonly modifyInPlace: boolean;
}

export const defaultOptions: SelectOptions = {
	depth: 0,
	isSubquery: false,
	onlyAnalyze: false,
	stage: "complete",
	withAllColumns: false,
	removeDuplicates: false,
	ignoreAlias: false,
	ignoreOptimizations: false,
	ignoreLimits: false,
	ignoreQuota: false,
	isExplain: false,
	parameterizedView: false,
	limitSettingsDone: false,
	modifyInPlace: false,
};

/** Options for the subqueries of a query. */
export function subqueryOptions(options: SelectOptions): SelectOptions {
	return { ...options, stage: "complete", depth: options.depth + 1, isSubquery: true };
}

/** What the rows of a query mean. */
export interface RowSemantic {
	readonly storage: StorageSemantic;
	readonly streaming: boolean;
}

/** A query after analysis. Its columns are known; the plan is made when it is asked for. */
export interface QueryInterpreter {
	readonly header: Header;
	readonly semantic: RowSemantic;
	readonly hasAggregation: boolean;
	/** Aggregates over a stream without windows, so that results change with time. */
	readonly hasGlobalStreamingAggregation: boolean;
	readonly ignoresLimits: boolean;
	readonly ignoresQuota: boolean;
	/** The query that uses this one aggregates, and has no use for totals. */
	ignoreTotals(): void;
	plan(): Promise<PlanStep>;
}

export type QueryNode = SelectQuery | SelectUnion;

/** Analyzes a query. `required` names the columns of the result that are wanted; all if it is empty. */
export async function interpretQuery(
	query: QueryNode,
	context: QueryContext,
	options: Partial<SelectOptions> = {},
	required: readonly string[] = [],
): Promise<QueryInterpreter> {
	const all = { ...defaultOptions, ...options };
	if (query.kind === "select") return SelectInterpreter.create(query, context, all, { required });
	if (isIntersect(query)) return IntersectInterpreter.create(query, context, all);
	return UnionInterpreter.create(query, context, all, required);
}

function isIntersect({ modes }: SelectUnion): boolean {
	return modes.length === 1 && /^(except|intersect)/.test(modes[0]!);
}

const headersKey = "headers of subqueries";

/** The columns of a subquery. They are kept for as long as the query runs, since they are asked for many times. */
export async function describeQuery(
	query: QueryNode,
	key: string,
	context: QueryContext,
	options: Partial<SelectOptions> = {},
): Promise<Pick<QueryInterpreter, "header" | "semantic">> {
	let known = context.storage.get(headersKey) as Map<string, Pick<QueryInterpreter, "header" | "semantic">> | undefined;
	if (!known) {
		known = new Map();
		context.storage.set(headersKey, known);
	}
	const found = known.get(key);
	if (found) return found;
	const { header, semantic } = await interpretQuery(query, context, { ...options, onlyAnalyze: true });
	const result = { header, semantic };
	known.set(key, result);
	return result;
}
