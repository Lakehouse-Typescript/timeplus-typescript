import type { Header } from "../common/block.ts";
import { untilReady } from "../functions/not-ready.ts";
import type { SelectQuery, SelectUnion } from "../parser/ast.ts";
import type { PlanStep } from "../processors/plan.ts";
import type { StreamFacts } from "../storage/table.ts";
import type { QueryContext } from "./context.ts";
import { fetchTables } from "./fetch-tables.ts";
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
	/** The query of a view, or a part of one. */
	readonly isOfView: boolean;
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
	isOfView: false,
	limitSettingsDone: false,
	modifyInPlace: false,
};

/** Options for the subqueries of a query. */
export function subqueryOptions(options: SelectOptions): SelectOptions {
	return { ...options, stage: "complete", depth: options.depth + 1, isSubquery: true };
}

/** A query after analysis. Its columns are known; the plan is made when it is asked for. */
export interface QueryInterpreter {
	readonly header: Header;
	readonly facts: StreamFacts;
	readonly hasAggregation: boolean;
	readonly ignoresLimits: boolean;
	readonly ignoresQuota: boolean;
	/** When the query starts again without a saved state, it comes to the same result, from old rows. Always so if it ends. */
	readonly isConsistentWithoutCheckpoint: boolean;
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
	await fetchTables(query, context);
	return untilReady(async () => {
		if (query.kind === "select") return SelectInterpreter.create(query, context, all, { required });
		if (isIntersect(query)) return IntersectInterpreter.create(query, context, all);
		return UnionInterpreter.create(query, context, all, required);
	});
}

function isIntersect({ modes }: SelectUnion): boolean {
	return modes.length === 1 && /^(except|intersect)/.test(modes[0]!);
}

/** What is known of a query without its plan. */
export type QueryDescription = Pick<QueryInterpreter, "header" | "facts" | "hasAggregation" | "isConsistentWithoutCheckpoint">;

const descriptionsKey = "descriptions of subqueries";

/** Describes a subquery. The answers are kept for as long as the query runs, since they are asked for many times. */
export async function describeQuery(
	query: QueryNode,
	text: string,
	context: QueryContext,
	options: Partial<SelectOptions> = {},
): Promise<QueryDescription> {
	let known = context.storage.get(descriptionsKey) as Map<string, QueryDescription> | undefined;
	if (!known) {
		known = new Map();
		context.storage.set(descriptionsKey, known);
	}
	const key = `${context.settings.string("query_mode")} ${text}`;
	const found = known.get(key);
	if (found) return found;
	const interpreter = await interpretQuery(query, context, { ...options, onlyAnalyze: true });
	const { header, facts, hasAggregation, isConsistentWithoutCheckpoint } = interpreter;
	const result = { header, facts, hasAggregation, isConsistentWithoutCheckpoint };
	known.set(key, result);
	return result;
}
