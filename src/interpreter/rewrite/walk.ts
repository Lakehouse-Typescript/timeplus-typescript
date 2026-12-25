import type { Expression, FunctionCall, Identifier, SelectQuery, SelectUnion, TableExpression } from "../../parser/index.ts";
import { type Clause, replaceAll, replaceInOrderBy, replaceInTables, replaceInWindow } from "../tree.ts";
import type { Rewritable } from "./context.ts";

/** Where in a query an expression stands. */
export type Place = Clause | "array_join" | "table";

/** What to do with the children of a node. */
export interface Visitor {
	/** Gives back the expression to put in place of the one it got. Subqueries come here too. */
	expression(node: Expression, place?: Place): Expression;
	/** The queries of a union. They are passed over if this is absent. */
	select?(query: SelectQuery): void;
	/** The tables of `FROM`. They are passed over if this is absent. */
	table?(table: TableExpression): void;
}

/** Looks at the direct children of an expression or of a query, in the order in which Proton does. */
export function visitChildren(node: Rewritable, visitor: Visitor): void {
	const replace = (child: Expression): Expression => visitor.expression(child);
	switch (node.kind) {
		case "function":
			replaceAll(node.args, replace);
			replaceAll(node.parameters, replace);
			if (node.window) replaceInWindow(node.window, replace);
			break;
		case "columns":
			replaceAll(node.list, replace);
			break;
		case "subquery":
			node.query = visitor.expression(node.query) as SelectUnion;
			break;
		case "union":
			for (const query of node.queries) {
				if (query.kind === "union") visitor.expression(query);
				else visitor.select?.(query);
			}
			break;
		case "select":
			visitClauses(node, visitor);
			break;
	}
}

function visitClauses(select: SelectQuery, visitor: Visitor): void {
	let place: Place;
	const replace = (child: Expression): Expression => visitor.expression(child, place);

	place = "with";
	for (const item of select.with ?? []) {
		if (item.kind === "with_expression") item.expression = replace(item.expression);
		else item.query = replace(item.query) as typeof item.query;
	}
	place = "select";
	replaceAll(select.select, replace);
	for (const element of select.from ?? []) {
		if (element.kind === "table") visitor.table?.(element.table);
		place = element.kind === "table" ? "from" : "array_join";
		replaceInTables(element, replace);
	}
	place = "prewhere";
	if (select.prewhere) select.prewhere = replace(select.prewhere);
	place = "where";
	if (select.where) select.where = replace(select.where);
	place = "partitionBy";
	replaceAll(select.partitionBy, replace);
	place = "shuffleBy";
	replaceAll(select.shuffleBy, replace);
	place = "groupBy";
	replaceAll(select.groupBy, replace);
	for (const set of select.groupingSets ?? []) replaceAll(set, replace);
	place = "having";
	if (select.having) select.having = replace(select.having);
	place = "windows";
	for (const { definition } of select.windows ?? []) replaceInWindow(definition, replace);
	place = "orderBy";
	replaceInOrderBy(select.orderBy, replace);
	place = "limitBy";
	replaceAll(select.distinctOn, replace);
	if (select.limitBy) {
		if (select.limitBy.offset) select.limitBy.offset = replace(select.limitBy.offset);
		select.limitBy.limit = replace(select.limitBy.limit);
		replaceAll(select.limitBy.by, replace);
	}
	place = "limit";
	if (select.offset) select.offset = replace(select.offset);
	if (select.limit) select.limit = replace(select.limit);
	place = "interpolate";
	for (const element of select.interpolate ?? []) element.expression = replace(element.expression);
}

/** The table function or the subquery of a table. */
export function visitTable(table: TableExpression, replace: (node: Expression) => Expression): void {
	if (table.func) table.func = replace(table.func) as FunctionCall;
	else if (table.subquery) table.subquery = replace(table.subquery) as typeof table.subquery;
}

export interface WalkOptions {
	/** Leaves first. By default a node comes before its children, and the children are those of the node put in its place. */
	readonly bottomUp?: boolean;
	/** Enter subqueries, also those of `FROM`, and the arguments of table functions. */
	readonly subqueries?: boolean;
	/** Tells whether to look at a child of `parent`. */
	readonly enter?: (child: Expression, parent: Rewritable, place: Place | undefined) => boolean;
}

/** Changes all expressions of a tree in place. Gives back the new root. */
export function rewrite<T extends Rewritable>(root: T, change: (node: Expression) => Expression, options: WalkOptions = {}): T {
	const { bottomUp = false, subqueries = false, enter } = options;

	function children(node: Rewritable): void {
		if (!subqueries && (node.kind === "union" || node.kind === "subquery")) return;
		visitChildren(node, {
			expression: (child, place) => (enter && !enter(child, node, place) ? child : visit(child)),
			...(subqueries && { select: children, table: (table: TableExpression) => visitTable(table, visit) }),
		});
	}

	function visit(node: Expression): Expression {
		if (bottomUp) {
			children(node);
			return change(node);
		}
		const changed = change(node);
		children(changed);
		return changed;
	}

	if (root.kind !== "select") return visit(root) as T;
	children(root);
	return root;
}

/** Looks at all function calls of a tree, subqueries included, from the top down. */
export function visitFunctions(root: Rewritable, visit: (node: FunctionCall) => void, options: WalkOptions = { subqueries: true }): void {
	rewrite(
		root,
		(node) => {
			if (node.kind === "function") visit(node);
			return node;
		},
		options,
	);
}

/** Calls `visit` for all queries in a statement: the direct ones and all that are inside of them, outer ones first. */
export function visitQueries(root: Rewritable, visit: (query: SelectQuery) => void, bottomUp = false): void {
	const enter = (node: Rewritable): void => {
		if (node.kind === "select" && !bottomUp) visit(node);
		visitChildren(node, visitor);
		if (node.kind === "select" && bottomUp) visit(node);
	};
	const expression = (node: Expression): Expression => {
		enter(node);
		return node;
	};
	const visitor: Visitor = { expression, select: enter, table: (table) => visitTable(table, expression) };
	enter(root);
}

/** The name of an identifier, with dots. */
export function nameOf(node: Identifier): string {
	return node.parts.length === 1 ? node.parts[0]! : node.parts.join(".");
}

/** The name of a column, or nothing if the node is no identifier or names a table. */
export function columnOf(node: Expression | undefined): string | undefined {
	return node?.kind === "identifier" && !node.isTable ? nameOf(node) : undefined;
}

export function literalOf(value: bigint | number | string | boolean): Expression {
	if (typeof value === "string") return { kind: "literal", value: { type: "string", value } };
	if (typeof value === "boolean") return { kind: "literal", value: { type: "bool", value } };
	return { kind: "literal", value: value < 0 ? { type: "int64", value: BigInt(value) } : { type: "uint64", value: BigInt(value) } };
}

/** Fields that do not make two expressions different. */
const notCompared = new Set([
	"alias",
	"preferAlias",
	"codeName",
	"coveredName",
	"afterWindow",
	"columnName",
	"legacyTupleName",
	"membership",
	"table",
]);

/** Text that is equal for trees that are equal. Aliases do not count. */
export function treeKey(node: unknown): string {
	if (typeof node === "string") return JSON.stringify(node);
	if (typeof node === "bigint") return `${node}n`;
	if (node === null || typeof node !== "object") return Object.is(node, -0) ? "-0" : String(node);
	if (Array.isArray(node)) return `[${node.map(treeKey).join()}]`;
	const fields: string[] = [];
	for (const key of Object.keys(node).sort()) {
		if (notCompared.has(key)) continue;
		const value = (node as Record<string, unknown>)[key];
		if (value === undefined || value === false) continue;
		if (key === "parts") fields.push(`parts:${JSON.stringify((value as string[]).join("."))}`);
		else fields.push(`${key}:${treeKey(value)}`);
	}
	return `{${fields.join()}}`;
}

export function sameTree(a: unknown, b: unknown): boolean {
	return a === b || treeKey(a) === treeKey(b);
}

export function aliasOf(node: Expression): string {
	return ("alias" in node && node.alias) || "";
}

/** Gives a node an alias, or takes it away with an empty one. */
export function setAlias<T extends Expression>(node: T, alias: string): T {
	if (alias) node.alias = alias;
	else delete node.alias;
	return node;
}

export const deltaColumn = "_tp_delta";
export const eventTimeColumn = "_tp_time";
export const sequenceColumn = "_tp_sn";

const inOperators = new Set([
	"in",
	"not_in",
	"null_in",
	"not_null_in",
	"global_in",
	"global_not_in",
	"global_null_in",
	"global_not_null_in",
]);

export function isInOperator(name: string): boolean {
	return inOperators.has(name);
}
