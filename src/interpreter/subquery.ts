import type { Header } from "../common/block.ts";
import type { Expression, Identifier, SelectQuery, Subquery, TableExpression } from "../parser/ast.ts";
import { cloneNode } from "../parser/index.ts";
import type { PlanStep } from "../processors/plan.ts";
import { ExpressionStep } from "../processors/steps/index.ts";
import { types } from "../types/index.ts";
import { ActionsDag } from "./actions.ts";
import { castFunction } from "./cast.ts";
import type { QueryContext } from "./context.ts";
import { isRowSource, setKey } from "./expression.ts";
import { findTable, getTable, resolveTableId, tableOfCall } from "./find-table.ts";
import { defaultOptions, interpretQuery, type QueryInterpreter, type SelectOptions, subqueryOptions } from "./query.ts";
import type { SeekPoint } from "./rewrite/seek.ts";
import { rewrite } from "./rewrite/walk.ts";
import { inFunctions, PreparedSet, type PreparedSets } from "./set.ts";
import { identifier } from "./tree.ts";

/** Limits on the result are about the whole query, and extremes too. */
export function subqueryContext(context: QueryContext): QueryContext {
	const child = context.child();
	child.settings.set("max_result_rows", "0");
	child.settings.set("max_result_bytes", "0");
	child.settings.set("extremes", "0");
	return child;
}

/**
 * Gives the columns of a subquery the types that its analysis said. They differ for `IN` with a set that the analysis does not have, which
 * makes a `low_cardinality` of one.
 */
export function withTypesOf(step: PlanStep, analyzed: Header, context: QueryContext): PlanStep {
	const known = new Map(Array.from(analyzed, ({ name, type }) => [name, type]));
	const wanted = step.header.map((column) => {
		const type = known.get(column.name) ?? column.type;
		return type.equals(column.type) ? column : { name: column.name, type };
	});
	if (wanted.every((column, i) => column === step.header[i])) return step;
	return new ExpressionStep(
		step,
		ActionsDag.converting(context, step.header, wanted, "name", castFunction(), types.string, { ignoreConstants: true }),
	);
}

type RowSource = Pick<TableExpression, "table" | "func" | "subquery">;

/**
 * Analyzes what stands on the right of `IN` or `JOIN`. A table is read by `SELECT` with all of its columns. `seekTo` says where a stream
 * is read from.
 */
export async function interpretSubquery(
	{ table, func, subquery }: RowSource,
	context: QueryContext,
	required: readonly string[],
	options: SelectOptions,
	seekTo?: SeekPoint,
): Promise<QueryInterpreter> {
	const child = subqueryContext(context);
	if (seekTo) child.settings.set("seek_to", seekTo.by === "time" ? new Date(Number(seekTo.point)).toISOString() : seekTo.text);
	const inner = subqueryOptions(options);
	if (subquery) return interpretQuery(subquery.query, child, { ...inner, removeDuplicates: true }, required);
	const source = func ? await tableOfCall(func, context) : getTable(resolveTableId(table!, context), context);
	const select: SelectQuery = {
		kind: "select",
		select: Array.from(source.metadata.columns.ordinary, ({ name }) => identifier(name)),
		from: [{ kind: "table", table: { kind: "table_expression", ...(func ? { func: cloneNode(func) } : { table: cloneNode(table!) }) } }],
	};
	return interpretQuery({ kind: "union", queries: [select], modes: [] }, child, inner, required);
}

/** Plans the queries on the right of all `IN` in a query, but not those of its subqueries. The rows are only read if they are needed. */
export async function prepareSets(root: SelectQuery | Expression, sets: PreparedSets, context: QueryContext, depth: number): Promise<void> {
	const sources = new Map<string, Subquery | Identifier>();
	const visit = (node: Expression): Expression => {
		const right = node.kind === "function" && inFunctions.has(node.name) ? node.args[1] : undefined;
		if (right && isRowSource(right)) sources.set(setKey(right), right);
		return node;
	};
	rewrite(root, visit, { enter: (_node, _parent, place) => place !== "with" });
	for (const [key, source] of sources) {
		if (sets.find(key)) continue;
		if (source.kind === "identifier") {
			const table = findTable(resolveTableId(source, context), context);
			if (table?.preparedSet) {
				sets.add(key, table.preparedSet);
				continue;
			}
		}
		const rows = source.kind === "subquery" ? { subquery: source } : { table: source };
		const interpreter = await interpretSubquery(rows, context, [], { ...defaultOptions, depth });
		sets.add(key, PreparedSet.ofSubquery(key, await interpreter.plan(), context.settings));
	}
}
