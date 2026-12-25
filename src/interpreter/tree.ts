import type { Expression, FunctionCall, Identifier, OrderByElement, SelectQuery, TablesElement, WindowDefinition } from "../parser/ast.ts";

/** Walking through syntax trees and changing them in place. A visitor gives back the node to put in place of the one it got. */
export type Replace = (node: Expression) => Expression;

export function replaceAll(list: Expression[] | undefined, replace: Replace): void {
	if (list) for (let i = 0; i < list.length; i++) list[i] = replace(list[i]!);
}

export function replaceInWindow(window: WindowDefinition, replace: Replace): void {
	replaceAll(window.partitionBy, replace);
	replaceInOrderBy(window.orderBy, replace);
	if (window.frame?.begin.offset) window.frame.begin.offset = replace(window.frame.begin.offset);
	if (window.frame?.end.offset) window.frame.end.offset = replace(window.frame.end.offset);
}

export function replaceInOrderBy(elements: OrderByElement[] | undefined, replace: Replace): void {
	for (const element of elements ?? []) {
		element.expression = replace(element.expression);
		const fill = element.withFill;
		if (!fill) continue;
		if (fill.from) fill.from = replace(fill.from);
		if (fill.to) fill.to = replace(fill.to);
		if (fill.step) fill.step = replace(fill.step);
		if (fill.staleness) fill.staleness = replace(fill.staleness);
	}
}

/** Changes the direct children of an expression. Queries inside of it are not entered. */
export function replaceChildren(node: Expression, replace: Replace): void {
	switch (node.kind) {
		case "function":
			replaceAll(node.parameters, replace);
			replaceAll(node.args, replace);
			if (node.window) replaceInWindow(node.window, replace);
			break;
		case "columns":
			replaceAll(node.list, replace);
			break;
	}
}

/** The clauses of a query that hold expressions, in the order in which Proton looks at them. */
export type Clause =
	| "with"
	| "select"
	| "from"
	| "prewhere"
	| "where"
	| "partitionBy"
	| "shuffleBy"
	| "groupBy"
	| "having"
	| "windows"
	| "orderBy"
	| "limitBy"
	| "limit"
	| "interpolate"
	| "emit";

const allClauses: readonly Clause[] = [
	"with",
	"select",
	"from",
	"prewhere",
	"where",
	"partitionBy",
	"shuffleBy",
	"groupBy",
	"having",
	"windows",
	"orderBy",
	"limitBy",
	"limit",
	"interpolate",
	"emit",
];

/** Changes the expressions of a query, clause by clause. Tables and subqueries in `FROM` are not entered, only `ON`, `USING` and `ARRAY JOIN`. */
export function replaceInSelect(select: SelectQuery, replace: Replace, clauses: Iterable<Clause> = allClauses): void {
	for (const clause of clauses) {
		switch (clause) {
			case "with":
				for (const item of select.with ?? []) if (item.kind === "with_expression") item.expression = replace(item.expression);
				break;
			case "select":
				replaceAll(select.distinctOn, replace);
				replaceAll(select.select, replace);
				break;
			case "from":
				for (const element of select.from ?? []) replaceInTables(element, replace);
				break;
			case "prewhere":
				if (select.prewhere) select.prewhere = replace(select.prewhere);
				break;
			case "where":
				if (select.where) select.where = replace(select.where);
				break;
			case "having":
				if (select.having) select.having = replace(select.having);
				break;
			case "partitionBy":
				replaceAll(select.partitionBy, replace);
				break;
			case "shuffleBy":
				replaceAll(select.shuffleBy, replace);
				break;
			case "groupBy":
				replaceAll(select.groupBy, replace);
				for (const set of select.groupingSets ?? []) replaceAll(set, replace);
				break;
			case "windows":
				for (const { definition } of select.windows ?? []) replaceInWindow(definition, replace);
				break;
			case "orderBy":
				replaceInOrderBy(select.orderBy, replace);
				break;
			case "limitBy":
				if (select.limitBy) {
					select.limitBy.limit = replace(select.limitBy.limit);
					if (select.limitBy.offset) select.limitBy.offset = replace(select.limitBy.offset);
					replaceAll(select.limitBy.by, replace);
				}
				break;
			case "limit":
				if (select.limit) select.limit = replace(select.limit);
				if (select.offset) select.offset = replace(select.offset);
				break;
			case "interpolate":
				for (const element of select.interpolate ?? []) element.expression = replace(element.expression);
				break;
			case "emit": {
				const session = select.emit?.session;
				if (session?.timeColumn) session.timeColumn = replace(session.timeColumn);
				if (session?.startColumn) session.startColumn = replace(session.startColumn);
				if (session?.endColumn) session.endColumn = replace(session.endColumn);
				break;
			}
		}
	}
}

export function replaceInTables(element: TablesElement, replace: Replace): void {
	if (element.kind === "array_join") replaceAll(element.expressions, replace);
	else if (element.join) {
		replaceAll(element.join.using, replace);
		if (element.join.on) element.join.on = replace(element.join.on);
	}
}

/** Changes an expression from the leaves up. Queries inside of it are not entered. */
export function replaceDeep(node: Expression, replace: Replace): Expression {
	const visit = (child: Expression): Expression => {
		replaceChildren(child, visit);
		return replace(child);
	};
	return visit(node);
}

/** Looks at an expression and all below it, from the top down. A visitor that gives back `false` keeps the walk out of the node. */
export function walk(node: Expression, visit: (node: Expression) => unknown): void {
	if (visit(node) === false) return;
	replaceChildren(node, (child) => {
		walk(child, visit);
		return child;
	});
}

export function walkSelect(select: SelectQuery, visit: (node: Expression) => unknown, clauses?: Iterable<Clause>): void {
	replaceInSelect(
		select,
		(child) => {
			walk(child, visit);
			return child;
		},
		clauses,
	);
}

export function identifier(name: string): Identifier {
	return { kind: "identifier", parts: name.split(".") };
}

export function call(name: string, ...args: Expression[]): FunctionCall {
	return { kind: "function", name, args };
}

/** Parameter names of `(x, y) -> …`. */
export function lambdaParameters(node: FunctionCall): Expression[] {
	const [parameters] = node.args;
	return parameters?.kind === "function" ? parameters.args : [];
}
