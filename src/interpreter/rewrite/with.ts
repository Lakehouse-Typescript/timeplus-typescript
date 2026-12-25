import {
	cloneNode,
	columnName,
	type Expression,
	type FunctionCall,
	formatNode,
	type SelectQuery,
	type Subquery,
	type WithItem,
} from "../../parser/index.ts";
import { call } from "../tree.ts";
import type { Rewritable } from "./context.ts";
import { aliasOf, isInOperator, nameOf, setAlias, visitChildren, visitTable } from "./walk.ts";

/** Names defined by `WITH`, and subqueries that can be taken apart. */

/** The expressions of a `WITH` by their aliases. */
export type WithExpressions = ReadonlyMap<string, Expression>;

export function withExpressions(items: readonly WithItem[]): Map<string, Expression> {
	const found = new Map<string, Expression>();
	for (const item of items) if (item.kind === "with_expression") found.set(aliasOf(item.expression), item.expression);
	return found;
}

/** Adds copies of the expressions whose names are not there yet. */
export function addWithExpressions(items: WithItem[], expressions: WithExpressions): void {
	const names = withExpressions(items);
	for (const [name, expression] of sorted(expressions)) {
		if (!names.has(name)) items.push({ kind: "with_expression", expression: cloneNode(expression) });
	}
}

function sorted(expressions: WithExpressions): [string, Expression][] {
	return [...expressions].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Goes to the queries, tables and expressions right below a node. */
function visitBelow(
	node: Rewritable,
	enter: (child: Rewritable) => void,
	clauses: (place: string | undefined) => boolean = () => true,
): void {
	const expression = (child: Expression): Expression => {
		enter(child);
		return child;
	};
	visitChildren(node, {
		expression: (child, place) => (clauses(place) ? expression(child) : child),
		select: enter,
		table: (table) => visitTable(table, expression),
	});
}

/** Hands expressions of `WITH` down to all subqueries (`enable_global_with_statement`). */
export function applyWithAlias(select: SelectQuery): void {
	const visit = (node: Rewritable, outer: WithExpressions): void => {
		if (node.kind !== "select") {
			visitBelow(node, (child) => visit(child, outer));
			return;
		}
		let inner = outer;
		if (node.with) {
			for (const item of node.with) {
				if (item.kind === "with_subquery") visit(item.query, inner);
				else {
					visit(item.expression, inner);
					inner = new Map(inner).set(aliasOf(item.expression), item.expression);
				}
			}
			addWithExpressions(node.with, outer);
		} else if (outer.size) {
			node.with = [];
			addWithExpressions(node.with, outer);
		}
		visitBelow(
			node,
			(child) => visit(child, inner),
			(place) => place !== "with",
		);
	};
	visit(select, new Map());
}

/** Table functions whose first argument can be a query. */
const takingQueries = new Set(["changelog", "dedup", "hop", "python_table", "rowify", "session", "table", "tumble"]);

/** True for table functions whose first argument can be a query. */
export function takesQuery(name: string): boolean {
	return takingQueries.has(name);
}

const builtInTableFunctions = new Set([
	...takingQueries,
	...["call", "cosn", "dictionary", "executable", "file", "generate_random", "iceberg", "input", "null", "numbers", "numbers_mt", "python"],
	...[
		"python_pipe",
		"python_query",
		"remote",
		"remote_secure",
		"s3",
		"s3Cluster",
		"url",
		"values",
		"view",
		"viewExplain",
		"zeros",
		"zeros_mt",
	],
]);

/** Puts the queries of `WITH name AS (…)` in place of their names, in `FROM`, behind `IN` and in table functions, also inside subqueries. */
export function applyWithSubquery(select: SelectQuery): void {
	type Subqueries = ReadonlyMap<string, Subquery>;

	const replaceArgument = (node: FunctionCall, position: number, subqueries: Subqueries): void => {
		const argument = node.args[position];
		if (argument?.kind !== "identifier" || argument.parts.length !== 1) return;
		const query = subqueries.get(nameOf(argument));
		if (query) node.args[position] = setAlias({ ...cloneNode(query), cteName: nameOf(argument) }, aliasOf(argument) || aliasOf(query));
	};

	const visit = (node: Rewritable, outer: Subqueries): void => {
		let inner = outer;
		if (node.kind === "select" && node.with) {
			for (const item of node.with) {
				if (item.kind === "with_subquery") {
					visit(item.query, inner);
					inner = new Map(inner).set(item.name, item.query);
				} else visit(item.expression, inner);
			}
		}
		visitChildren(node, {
			expression(child, place) {
				if (place !== "with") visit(child, inner);
				return child;
			},
			select: (query) => visit(query, inner),
			table(table) {
				visitTable(table, (child) => {
					visit(child, inner);
					return child;
				});
				if (table.table?.parts.length === 1) {
					const name = nameOf(table.table);
					const query = inner.get(name);
					if (!query) return;
					delete table.table;
					table.subquery = { ...cloneNode(query), cteName: name };
				} else if (table.func && !builtInTableFunctions.has(table.func.name)) replaceArgument(table.func, 0, inner);
			},
		});
		if (node.kind === "function") {
			if (isInOperator(node.name)) replaceArgument(node, 1, inner);
			if (takesQuery(node.name)) replaceArgument(node, 0, inner);
		}
	};
	visit(select, new Map());
}

/** Merges a plain subquery in `FROM` into the query around it (`unnest_subqueries`). */
export function unnestSubqueries(select: SelectQuery): void {
	const element = select.from?.length === 1 ? select.from[0] : undefined;
	const subquery = element?.kind === "table" ? element.table.subquery : undefined;
	if (element?.kind !== "table" || !subquery || element.table.alias || subquery.query.queries.length !== 1) return;
	const [inner] = subquery.query.queries;
	if (inner?.kind !== "select") return;
	unnestSubqueries(inner);
	if (inner.groupBy || inner.groupingSets || inner.having || inner.orderBy || inner.limitBy || inner.limit || inner.offset) return;
	if (inner.distinct || inner.distinctOn || inner.with) return;

	/** Columns of the subquery that were not used yet, by name. */
	const columns = new Map<string, Expression>();
	const list: Expression[] = [];
	let hasAsterisk = false;
	for (const column of inner.select) {
		if (isAsterisk(column)) {
			if (!hasAsterisk) list.push(column);
			hasAsterisk = true;
		} else if (column.kind === "identifier") {
			const name = aliasOf(column) || columnName(column);
			if (columns.has(name)) continue;
			columns.set(name, column);
			list.push(column);
		} else return;
	}
	if (!hasAsterisk && !select.select.every((column) => usesOnly(column, columns))) return;

	const shown = hasAsterisk ? list.filter((column) => column.kind !== "identifier" || aliasOf(column)) : list;
	const rewriteList = (nodes: Expression[]): Expression[] =>
		nodes.flatMap((node) => (node.kind === "asterisk" ? shown : [node])).map((node) => replaceColumns(node, columns, false));
	if (select.groupBy) select.groupBy = rewriteList(select.groupBy);
	select.select = rewriteList(select.select);
	for (const clause of ["where", "prewhere"] as const) {
		const condition = inner[clause];
		if (condition) select[clause] = select[clause] ? call("and", condition, select[clause]) : condition;
	}
	if (inner.from) select.from = inner.from;
	else delete select.from;
}

function isAsterisk(node: Expression): boolean {
	return node.kind === "asterisk" || node.kind === "qualified_asterisk";
}

function usesOnly(node: Expression, columns: ReadonlyMap<string, Expression>): boolean {
	if (isAsterisk(node)) return true;
	if (node.kind === "identifier" && !columns.has(columnName(node))) return false;
	let result = true;
	visitBelow(node, (child) => {
		if (child.kind !== "select") result &&= usesOnly(child, columns);
	});
	return result;
}

/** Each column is replaced only once, as in Proton. */
function replaceColumns(node: Expression, columns: Map<string, Expression>, dropAlias: boolean): Expression {
	const alias = aliasOf(node);
	if (node.kind === "identifier") {
		const name = nameOf(node);
		const column = columns.get(name);
		if (!column) return node;
		columns.delete(name);
		return setAlias(cloneNode(column), dropAlias ? "" : alias || aliasOf(column));
	}
	const isCall = node.kind === "function";
	const text = alias || (isCall ? formatNode(node) : "");
	visitChildren(node, { expression: (child) => replaceColumns(child, columns, true) });
	if (isCall && text !== formatNode(node)) setAlias(node, text);
	return node;
}
