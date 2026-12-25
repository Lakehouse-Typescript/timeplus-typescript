import { LibcxxMap } from "../../aggregates/hash-map-order.ts";
import type { Header, NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { formatNames } from "../../common/hints.ts";
import {
	cloneNode,
	columnName,
	type Expression,
	type FunctionCall,
	formatExpressions,
	type Identifier,
	type OrderByElement,
	type SelectQuery,
	type WindowDefinition,
} from "../../parser/index.ts";
import type { ColumnsDescription } from "../../storage/columns.ts";
import { resolveSubcolumn } from "../../types/subcolumns.ts";
import type { Aliases } from "../tables.ts";
import { replaceInOrderBy } from "../tree.ts";
import { lambdaParameterNames } from "./aliases.ts";
import type { Rewritable, RewriteContext } from "./context.ts";
import { castIfNeeded } from "./types.ts";
import { aliasOf, columnOf, deltaColumn, eventTimeColumn, nameOf, type Place, rewrite, setAlias, visitChildren } from "./walk.ts";

/** Finding out what a query uses, and changes of the list of its columns. */

/** The columns that a query needs. */
export interface RequiredColumns {
	readonly names: ReadonlySet<string>;
	/** How often a name is used. */
	count(name: string): number;
	readonly hasJoin: boolean;
	readonly hasArrayJoin: boolean;
}

function splitNested(name: string): [table: string, column: string] {
	const dot = name.indexOf(".");
	return dot <= 0 || dot === name.length - 1 ? [name, ""] : [name.slice(0, dot), name.slice(dot + 1)];
}

/** The name by which other parts of the query can use an expression. */
export function resultName(node: Expression): string {
	return aliasOf(node) || columnName(node);
}

export function collectRequiredColumns(query: Rewritable): RequiredColumns {
	const counts = new Map<string, number>();
	/** Parameters of the lambdas around the current place. */
	const parameters = new Set<string>();
	/** Names of computed things. */
	const computed = new Set<string>();
	/** Columns with the name of something computed, that are needed all the same. */
	const masked = new Set<string>();
	const arrayJoined = new Set<string>();
	let hasJoin = false;
	let hasArrayJoin = false;

	const addAlias = (node: Expression): void => {
		const alias = aliasOf(node);
		if (!alias) return;
		if (counts.has(alias)) masked.add(alias);
		computed.add(alias);
	};
	const addColumn = (node: Expression | undefined): void => {
		const name = columnOf(node);
		if (name !== undefined) counts.set(name, (counts.get(name) ?? 0) + 1);
	};

	const visit = (node: Expression, place?: Place): Expression => {
		if (place === "with" || place === "select" || place === "interpolate") return node;
		if (place === "array_join") {
			const alias = aliasOf(node);
			if (alias) arrayJoined.add(alias);
			if (node.kind === "identifier") {
				arrayJoined.add(nameOf(node));
				return node;
			}
		}
		if (node.kind === "identifier") {
			if (!parameters.has(nameOf(node))) addColumn(node);
		} else if (node.kind === "function" && node.name === "lambda") {
			addAlias(node);
			const added = lambdaParameterNames(node).filter((name) => !parameters.has(name));
			for (const name of added) parameters.add(name);
			visit(node.args[1]!);
			for (const name of added) parameters.delete(name);
		} else if (node.kind !== "subquery" && node.kind !== "union") {
			visitChildren(node, { expression: (child) => visit(child) });
			if (node.kind === "function") addAlias(node);
		}
		return node;
	};

	if (query.kind === "select") {
		const selected = new Set<string>();
		for (const node of query.select) {
			selected.add(resultName(node));
			if (node.kind === "identifier") addColumn(node);
			else addAlias(node);
		}
		const visitInterpolated = (node: Expression): Expression => {
			if (node.kind === "identifier") {
				if (!selected.has(columnName(node))) addColumn(node);
			} else if (node.kind === "function") visitChildren(node, { expression: visitInterpolated });
			return node;
		};
		for (const element of query.interpolate ?? []) visitInterpolated(element.expression);
		for (const element of query.from ?? []) {
			if (element.kind === "array_join") {
				hasArrayJoin = true;
				if (!element.expressions.length) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Expected not empty expression_list");
			} else if (element.join) hasJoin = true;
		}
		visitChildren(query, { expression: visit });
		const session = query.emit?.session;
		if (session) {
			addColumn(session.timeColumn ?? { kind: "identifier", parts: [eventTimeColumn] });
			addColumn(session.startColumn);
			addColumn(session.endColumn);
		}
		// Once more, now that all aliases are known.
		for (const node of query.select) visit(node);
	} else visit(query);

	const names = new Set<string>();
	for (const name of counts.keys()) {
		if (arrayJoined.has(name) || arrayJoined.has(splitNested(name)[0])) continue;
		if (!computed.has(name) || masked.has(name)) names.add(name);
	}
	return { names, count: (name) => counts.get(name) ?? 0, hasJoin, hasArrayJoin };
}

/** The names of `ARRAY JOIN`: what is joined and what it is called afterwards. */
export interface ArrayJoinNames {
	readonly aliasToName: Map<string, string>;
	readonly nameToAlias: Map<string, string>;
	/** From the name of a resulting column to the array it is made of. */
	readonly resultToSource: Map<string, string>;
}

/** Empty maps if the query has no `ARRAY JOIN`. */
export function collectArrayJoin(select: SelectQuery, aliases: Aliases, sourceColumns: Header): ArrayJoinNames {
	const aliasToName = new Map<string, string>();
	const nameToAlias = new Map<string, string>();
	const resultToSource = new Map<string, string>();
	const names = { aliasToName, nameToAlias, resultToSource };
	const joined = select.from?.find((element) => element.kind === "array_join");
	if (joined?.kind !== "array_join") return names;

	for (const node of joined.expressions) {
		const name = columnName(node);
		const alias = resultName(node);
		if (alias === name && node.kind !== "identifier") {
			throw new DbError("ALIAS_REQUIRED", `No alias for non-trivial value in ARRAY JOIN: ${name}`);
		}
		if (aliasToName.has(alias) || aliases.has(alias)) {
			throw new DbError("MULTIPLE_EXPRESSIONS_FOR_ALIAS", `Duplicate alias in ARRAY JOIN: ${alias}`);
		}
		aliasToName.set(alias, name);
		nameToAlias.set(name, alias);
	}

	const visit = (node: Expression, place?: Place): Expression => {
		if (place === "from") return node;
		if (node.kind === "identifier") {
			if (place !== "array_join") addName(node);
		} else if (node.kind !== "subquery") visitChildren(node, { expression: (child) => visit(child) });
		return node;
	};
	const addName = (node: Identifier): void => {
		if (node.isTable) return;
		const name = nameOf(node);
		const [table, column] = splitNested(name);
		if (aliasToName.has(name)) resultToSource.set(name, aliasToName.get(name)!);
		else if (aliasToName.has(table) && column) resultToSource.set(name, `${aliasToName.get(table)}.${column}`);
		else if (nameToAlias.has(name)) resultToSource.set(nameToAlias.get(name)!, name);
		else if (nameToAlias.has(table) && column) resultToSource.set(`${nameToAlias.get(table)}.${column}`, name);
	};
	visitChildren(select, { expression: visit });

	// Nothing of it is used, but the number of rows depends on it.
	if (!resultToSource.size) {
		const [first] = joined.expressions;
		if (!first) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "ARRAY JOIN requires an argument");
		const source = columnName(first);
		const result = resultName(first);
		if (first.kind !== "identifier" || sourceColumns.some(({ name }) => name === source)) resultToSource.set(result, source);
		else {
			const column = sourceColumns.find(({ name }) => {
				const dot = name.lastIndexOf(".");
				return dot === source.length && name.startsWith(source) && dot + 1 < name.length;
			});
			if (!column) throw new DbError("EMPTY_NESTED_STREAM", `No columns in nested stream ${source}`);
			resultToSource.set(result + column.name.slice(source.length), column.name);
		}
	}
	return names;
}

export function isWindowCall(node: Expression): boolean {
	return node.kind === "function" && (node.window !== undefined || node.windowName !== undefined);
}

/** True for aggregate functions that are not computed over a window. */
export function isAggregateCall(node: Expression, context: RewriteContext): boolean {
	return node.kind === "function" && !isWindowCall(node) && context.findAggregateFunction(node.name) !== undefined;
}

/** Calls `visit` for aggregate and window functions; what is inside of aggregate functions is not looked at. */
function findCalls(root: Rewritable, context: RewriteContext, visit: (node: FunctionCall, isAggregate: boolean) => void): void {
	const enter = (node: Expression, place?: Place): Expression => {
		if (place === "with" || node.kind === "subquery") return node;
		if (isAggregateCall(node, context)) visit(node as FunctionCall, true);
		else {
			if (isWindowCall(node)) visit(node as FunctionCall, false);
			visitChildren(node, { expression: (child) => enter(child) });
		}
		return node;
	};
	if (root.kind === "select") visitChildren(root, { expression: enter });
	else enter(root);
}

/** Aggregate functions, or else window functions, each once. Nothing is checked. */
export function collectCalls(root: Rewritable, context: RewriteContext, aggregates: boolean): FunctionCall[] {
	const found = new Map<string, FunctionCall>();
	const seen = new Set<string>();
	findCalls(root, context, (node, isAggregate) => {
		const name = columnName(node);
		if (seen.has(name)) return;
		seen.add(name);
		if (isAggregate === aggregates) found.set(name, node);
	});
	return [...found.values()];
}

/** Throws if there is an aggregate function in an expression. `where` is text such as `in WHERE`. */
export function assertNoAggregates(node: Expression, where: string, context: RewriteContext): void {
	findCalls(node, context, (found, isAggregate) => {
		if (!isAggregate) return;
		throw new DbError("ILLEGAL_AGGREGATION", `Aggregate function ${columnName(found)} is found ${where} in query`);
	});
}

export function assertNoWindows(node: Expression, where: string, context: RewriteContext): void {
	findCalls(node, context, (found, isAggregate) => {
		if (isAggregate) return;
		throw new DbError("ILLEGAL_AGGREGATION", `Window function ${columnName(found)} is found ${where} in query`);
	});
}

/** The aggregate functions of a query, each once. Throws if one is where it must not be. */
export function collectAggregates(query: Rewritable, context: RewriteContext): FunctionCall[] {
	if (query.kind === "select") {
		if (query.where) assertNoAggregates(query.where, "in WHERE", context);
		if (query.prewhere) assertNoAggregates(query.prewhere, "in PREWHERE", context);
		for (const node of query.partitionBy ?? []) assertNoAggregates(node, "in PARTITION BY", context);
		for (const node of query.shuffleBy ?? []) assertNoAggregates(node, "in SHUFFLE BY", context);
	}
	const aggregates = collectCalls(query, context, true);
	for (const { args } of aggregates) {
		for (const argument of args) {
			assertNoAggregates(argument, "inside another aggregate function", context);
			// Window functions are computed later.
			if (query.kind === "select") assertNoWindows(argument, "inside an aggregate function", context);
		}
	}
	return aggregates;
}

/** The expressions of `PARTITION BY`, `ORDER BY` and of the frame. */
function windowExpressions(window: WindowDefinition): Expression[] {
	const found: Expression[] = [...(window.partitionBy ?? [])];
	const orderBy: OrderByElement[] = window.orderBy ?? [];
	replaceInOrderBy(orderBy, (node) => {
		found.push(node);
		return node;
	});
	const { begin, end } = window.frame ?? {};
	if (begin?.offset) found.push(begin.offset);
	if (end?.offset) found.push(end.offset);
	return found;
}

/** The window functions of a query, each once. Throws if one is where it must not be. */
export function collectWindowFunctions(select: SelectQuery, context: RewriteContext): FunctionCall[] {
	if (select.having) assertNoWindows(select.having, "in HAVING", context);
	if (select.where) assertNoWindows(select.where, "in WHERE", context);
	if (select.prewhere) assertNoWindows(select.prewhere, "in PREWHERE", context);
	for (const { definition } of select.windows ?? []) {
		for (const node of windowExpressions(definition)) assertNoWindows(node, "in WINDOW", context);
	}
	for (const node of select.partitionBy ?? []) assertNoWindows(node, "in PARTITION BY", context);
	for (const node of select.shuffleBy ?? []) assertNoWindows(node, "in SHUFFLE BY", context);

	const found = collectCalls(select, context, false);
	for (const { args, window } of found) {
		for (const argument of args) assertNoWindows(argument, "inside another window function", context);
		for (const node of window ? windowExpressions(window) : []) assertNoWindows(node, "inside window definition", context);
	}
	return found;
}

/** Finds the outermost expressions that need the result of a window function, and sets {@link FunctionCall.afterWindow} in them. */
export function markAfterWindow(query: Rewritable): FunctionCall[] {
	const found: FunctionCall[] = [];
	const hasWindow = (node: Expression): boolean => {
		if (node.kind !== "function") return false;
		if (isWindowCall(node)) return true;
		return node.args.filter(hasWindow).length > 0;
	};
	const visit = (node: Expression, place?: Place): Expression => {
		if (place === "with" || node.kind !== "function") return node;
		if (!isWindowCall(node) && hasWindow(node)) {
			node.afterWindow = true;
			found.push(node);
		}
		return node;
	};
	if (query.kind === "select") visitChildren(query, { expression: visit });
	else visit(query);
	return found;
}

/** Gives columns of the result with the same name different ones: `a`, `a_1`, … */
export function renameDuplicatedColumns(select: SelectQuery): void {
	const names = new Set(select.select.map(resultName));
	const assigned = new Set<string>();
	select.select.forEach((node, position) => {
		let name = resultName(node);
		if (assigned.has(name)) {
			let i = 1;
			while (names.has(`${name}_${i}`)) i++;
			name = `${name}_${i}`;
			// The same object may stand elsewhere in the tree.
			select.select[position] = setAlias(cloneNode(node), name);
			names.add(name);
		}
		assigned.add(name);
	});
}

function hasArrayJoinCall(node: Expression): boolean {
	let found = false;
	rewrite(node, (child) => {
		if (child.kind === "function" && child.name === "array_join") found = true;
		return child;
	});
	return found;
}

/** Drops columns of the result that nobody asks for. */
export function removeUnneededColumns(
	select: SelectQuery,
	required: readonly string[],
	removeDuplicates: boolean,
	context: RewriteContext,
): void {
	const counts = new Map<string, number>();
	if (required.length) for (const name of required) counts.set(name, removeDuplicates ? 1 : (counts.get(name) ?? 0) + 1);
	else if (removeDuplicates) for (const node of select.select) counts.set(resultName(node), 1);
	else return;

	const isGrouped = select.groupBy !== undefined || select.groupingSets !== undefined;
	const removed = new Set<string>();
	const kept = select.select.filter((node) => {
		const name = resultName(node);
		const count = counts.get(name);
		if (count) {
			counts.set(name, count - 1);
			return true;
		}
		// These decide about the number of rows.
		if (select.distinct || hasArrayJoinCall(node)) return true;
		removed.add(name);
		if (node.kind !== "function") return false;
		// The columns that `untuple` gives are not known yet. Without its last aggregate function, a query gives other rows.
		if (node.name === "untuple") return true;
		return context.findAggregateFunction(node.name) !== undefined && (!isGrouped || counts.has(deltaColumn));
	});
	for (const name of [...counts.keys()].sort()) {
		for (let count = counts.get(name)!; count > 0; count--) kept.push({ kind: "identifier", parts: [name] });
	}
	if (select.interpolate?.length) {
		select.interpolate = select.interpolate.filter(({ column }) => !removed.has(column));
		if (!select.interpolate.length) delete select.interpolate;
	}
	select.select = kept;
}

/**
 * Puts the expressions of `ALIAS` columns in place of their names (`optimize_respect_aliases`), except in `ON` and `USING`.
 * Gives back whether anything changed.
 */
export function replaceAliasColumns(
	query: Rewritable,
	columns: ColumnsDescription,
	arrayJoin: Pick<ArrayJoinNames, "resultToSource">,
	context: RewriteContext,
): boolean {
	const joined = new Set([...arrayJoin.resultToSource.keys(), ...arrayJoin.resultToSource.values()]);
	const parameters = new Set<string>();
	let changed = false;

	function replaceColumn(node: Identifier): Expression {
		const name = columnOf(node);
		if (name === undefined || joined.has(name) || parameters.has(name)) return node;
		const column = columns.get(name);
		if (column?.defaultKind !== "alias" || !column.defaultExpression) return node;
		const expression = cloneNode(column.defaultExpression);
		if (joined.has(columnName(expression))) return node;
		changed = true;
		const result = setAlias(castIfNeeded(expression, column.type, columns, context), aliasOf(node) || name);
		return visit(result);
	}

	function visit(node: Expression, place?: Place): Expression {
		if (place === "from" || place === "array_join") return node;
		if (node.kind === "identifier") return replaceColumn(node);
		if (node.kind === "function" && node.name === "lambda") {
			const added = lambdaParameterNames(node).filter((name) => !parameters.has(name));
			for (const name of added) parameters.add(name);
			node.args[1] = visit(node.args[1]!);
			for (const name of added) parameters.delete(name);
		} else if (node.kind !== "subquery") visitChildren(node, { expression: (child) => visit(child) });
		return node;
	}

	if (query.kind !== "select") {
		visit(query);
		return changed;
	}
	visitChildren(query, { expression: visit });
	return changed;
}

function hashSetOf(names: Iterable<string>): LibcxxMap<true> {
	const set = new LibcxxMap<true>();
	for (const name of names) if (!set.get(name)) set.add(name, true);
	return set;
}

const namesOf = (set: LibcxxMap<true>): string[] => Array.from(set.entries(), ([name]) => name as string);

/** Names in the order that a hash set has in Proton after they were put into it one by one. */
export const inHashOrder = (names: Iterable<string>): string[] => namesOf(hashSetOf(names));

/** Names of {@link RequiredColumns} in the order in which errors list them, and those of them that are missing, which have another order. */
export function orderForErrors(
	names: Iterable<string>,
	isMissing: (name: string) => boolean,
	added: Iterable<string> = [],
): { required: string[]; missing: string[] } {
	const all = hashSetOf(inHashOrder(names));
	const required = namesOf(all);
	for (const name of added) if (!all.get(name)) all.add(name, true);
	return { required, missing: namesOf(all.copy()).filter(isMissing) };
}

const quoted = (names: Iterable<string>): string => Array.from(names, (name) => ` '${name}'`).join("");

/** The error for names in `text` that are no columns. The table, if there is one, knows names that look like them. */
export function missingColumns(
	{ missing, required }: ReturnType<typeof orderForErrors>,
	text: string,
	table: { columnHints(name: string): string[] } | undefined,
	hasColumns: boolean,
): DbError {
	let message = `Missing columns:${quoted(missing)} while processing query: '${text}', required columns:${quoted(required)}`;
	if (table) {
		const hints = required.flatMap((name) => table.columnHints(name));
		if (hints.length > 0) message += `, maybe you meant: ${formatNames(hints)}`;
	} else message += hasColumns ? quoted(required) : ", no source columns";
	return new DbError("UNKNOWN_IDENTIFIER", message);
}

/** The columns, and parts of columns, that expressions need. Throws if there is no such column. */
export function columnsFor(expressions: readonly Expression[], columns: readonly NameAndType[]): NameAndType[] {
	const byName = new Map(columns.map((column) => [column.name, column]));
	const names = expressions.flatMap((expression) => [...collectRequiredColumns(expression).names]);
	const found = new Map<string, NameAndType>();
	for (const name of names) {
		const type = (byName.get(name) ?? resolveSubcolumn(byName, name)?.part)?.type;
		if (type) found.set(name, { name, type });
	}
	const isMissing = (name: string): boolean => !found.has(name);
	if (names.some(isMissing)) {
		throw missingColumns(orderForErrors(names, isMissing), formatExpressions(expressions), undefined, columns.length > 0);
	}
	return [...found.values()];
}
