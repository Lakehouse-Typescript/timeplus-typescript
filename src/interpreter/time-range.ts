import { formatNode, type Identifier, parseExpression, type SelectQuery, type Statement } from "../parser/index.ts";
import type { QueryContext } from "./context.ts";
import { eventTimeColumn } from "./rewrite/walk.ts";
import { call, identifier } from "./tree.ts";

/** The time between which rows are wanted, as texts of expressions. Clients can send it along with a query. */
export interface TimeRange {
	readonly start?: string;
	readonly end?: string;
}

function hasEventTime(table: Identifier, context: QueryContext): boolean {
	const name = table.parts.at(-1)!;
	const database = table.parts.at(-2) ?? context.currentDatabase;
	const found = context.catalog.getDatabase(database) && context.catalog.find({ database, name });
	return found?.queryMetadata.columns.get(eventTimeColumn)?.type.id === "datetime64";
}

/** Adds the conditions to the query that reads a table, which can be deep in the first of its tables. */
function limitQuery(select: SelectQuery, range: TimeRange, context: QueryContext): void {
	const [first] = select.from ?? [];
	if (first?.kind !== "table") return;
	const { table, subquery } = first.table;
	if (subquery) {
		limitUnion(subquery.query, range, context);
		return;
	}
	if (!table || !hasEventTime(table, context)) return;
	const parse = (text: string) => parseExpression(text, { maxSize: context.settings.number("max_query_size") });
	const parts = [];
	if (range.end) parts.push(call("less", identifier(eventTimeColumn), parse(range.end)));
	if (range.start) parts.push(call("greater_or_equals", identifier(eventTimeColumn), parse(range.start)));
	const condition = parts.length > 1 ? call("and", ...parts) : parts[0]!;
	select.where = select.where ? call("and", condition, select.where) : condition;
}

/** Only the first query of a union gets the conditions, once for each query that there is. */
function limitUnion(node: Statement, range: TimeRange, context: QueryContext): void {
	if (node.kind !== "union") return;
	const [first] = node.queries;
	for (const query of node.queries) if (query.kind === "select" && first?.kind === "select") limitQuery(first, range, context);
}

/** Lets a query read only rows of the wanted time. */
export function applyTimeRange(statement: Statement, context: QueryContext): void {
	const { timeRange } = context;
	if (!timeRange?.start && !timeRange?.end) return;
	limitUnion(statement, timeRange, context);
	context.text = formatNode(statement);
}
