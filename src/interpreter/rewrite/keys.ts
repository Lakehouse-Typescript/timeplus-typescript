import {
	aliasOrColumnName,
	cloneNode,
	columnName,
	type Expression,
	type FunctionCall,
	type Identifier,
	type OrderByElement,
	type SelectQuery,
} from "../../parser/index.ts";
import type { DataType } from "../../types/index.ts";
import type { TableColumns } from "../tables.ts";
import { dependsOnKeysOnly } from "./aggregate-calls.ts";
import { isAggregateCall, isWindowCall } from "./collect.ts";
import { functionNamed, type RewriteContext } from "./context.ts";
import { chooseTableByColumn } from "./names.ts";
import { aliasOf, nameOf, setAlias, treeKey, visitChildren, visitFunctions, visitQueries } from "./walk.ts";

/** Fewer and simpler expressions in `GROUP BY`, `ORDER BY`, `LIMIT BY`, `USING` and `DISTINCT`. */

/** The last part of a name. */
function shortName({ parts }: Identifier): string {
	return parts.at(-1)!;
}

/** Whether injectivity depends on a dictionary; such functions are left alone. */
const dictionaryFunction = /^dict_get(_string|_u?int(8|16|32|64)|_float(32|64)|_date|_datetime)?$/;

/** The alias of the function is the name of a column in it, as in `to_string(a) AS a`. */
function hidesArgument(node: FunctionCall): boolean {
	const { alias } = node;
	if (!alias) return false;
	let found = false;
	const visit = (child: Expression): Expression => {
		if (child.kind === "identifier" && aliasOrColumnName(child) === alias) found = true;
		visitChildren(child, { expression: visit });
		return child;
	};
	for (const argument of node.args) visit(argument);
	return found;
}

/** Takes injective functions and constants out of `GROUP BY`. The order of the keys changes as in Proton. */
export function simplifyGroupBy(select: SelectQuery, context: RewriteContext): void {
	const keys = select.groupBy;
	if (!keys) return;
	const isPosition = (node: Expression): boolean => {
		if (!context.settings.bool("enable_positional_arguments")) return false;
		if (node.kind !== "literal" || node.value.type !== "uint64") return false;
		return node.value.value > 0n && node.value.value <= BigInt(select.select.length);
	};
	const remove = (i: number): void => {
		const last = keys.pop()!;
		if (i < keys.length) keys[i] = last;
	};
	for (let i = 0; i < keys.length; ) {
		const key = keys[i]!;
		if (key.kind === "literal" && !isPosition(key)) remove(i);
		else if (
			key.kind === "function" &&
			!dictionaryFunction.test(key.name) &&
			functionNamed(key.name, context).injective &&
			!hidesArgument(key)
		) {
			remove(i);
			keys.push(...key.args.filter(({ kind }) => kind !== "literal"));
		} else i++;
	}
	// Without a key there would be no aggregation. This number is no position of a column.
	if (!keys.length) keys.push({ kind: "literal", value: { type: "int64", value: -1n } });
}

/** `GROUP BY a, b, a + b` → `GROUP BY a, b` */
export function removeFunctionsOfKeys(select: SelectQuery): void {
	const keys = select.groupBy;
	if (!keys?.some(({ kind }) => kind === "function")) return;
	const names = new Set(keys.map(columnName));
	for (const key of keys) {
		if (key.kind !== "function" || !key.args.length) continue;
		if (key.args.every((argument) => dependsOnKeysOnly(argument, names, shortName))) names.delete(columnName(key));
	}
	select.groupBy = keys.filter((key) => names.has(columnName(key)));
}

/** The names of all keys of a query, those of grouping sets too. */
export function namesOfKeys(select: SelectQuery): Set<string> {
	return new Set([...(select.groupBy ?? []), ...(select.groupingSets?.flat() ?? [])].map(columnName));
}

function dependsOnOrder(select: SelectQuery, context: RewriteContext): boolean {
	let found = false;
	const { from, prewhere, where, having, limit, offset, settings, ...lists } = select;
	visitFunctions({ ...lists }, ({ name }) => {
		if (context.findAggregateFunction(name)?.dependsOnOrder || context.findFunction(name)?.stateful) found = true;
	});
	return found;
}

/** Takes `ORDER BY` away from the first subquery of `FROM` if the query around it sorts or groups anyway. */
export function removeInnerOrderBy(root: SelectQuery, context: RewriteContext): void {
	visitQueries(root, (select) => {
		if (!select.orderBy && !select.groupBy && !select.groupingSets) return;
		const [first] = select.from ?? [];
		if (!first || dependsOnOrder(select, context)) return;
		let inner: SelectQuery | undefined;
		visitQueries({ kind: "select", select: [], from: [first] }, (query) => {
			if (query.select.length) inner ??= query;
		});
		if (!inner?.orderBy || inner.limitBy || inner.limit || inner.offset) return;
		if (inner.orderBy.some(({ withFill }) => withFill)) return;
		delete inner.orderBy;
	});
}

/** The query of `FROM` if it is one simple subquery. */
function simpleSubquery({ from }: SelectQuery): SelectQuery | undefined {
	const [first] = from ?? [];
	if (from?.length !== 1 || first?.kind !== "table") return undefined;
	const [inner, second] = first.table.subquery?.query.queries ?? [];
	return inner?.kind === "select" && !second && !inner.settings ? inner : undefined;
}

/** Names of the columns that are different in each row, or none if that is not known. */
function distinctNames(select: SelectQuery): Set<string> {
	const none = new Set<string>();
	let inner = none;
	if (!select.distinct) {
		const subquery = simpleSubquery(select);
		if (subquery) inner = distinctNames(subquery);
		if (!inner.size) return none;
	}
	const names = new Set<string>();
	for (const node of select.select) {
		const alias = aliasOf(node);
		if (node.kind === "identifier") {
			const name = shortName(node);
			if (select.distinct || inner.has(name)) names.add(alias || name);
		} else if (select.distinct && alias) names.add(alias);
	}
	return select.distinct || names.size === inner.size ? names : none;
}

/** Takes `DISTINCT` away if the subquery of `FROM` has it for the same columns. */
export function removeOuterDistinct(select: SelectQuery): void {
	const inner = simpleSubquery(select);
	if (!inner) return;
	const known = distinctNames(inner);
	const selected = new Set<string>();
	for (const node of select.select) {
		if (node.kind !== "identifier" || !known.has(shortName(node))) return;
		selected.add(shortName(node));
	}
	if (selected.size === known.size) delete select.distinct;
}

/** True if the value follows from the values of the given columns. */
function followsFrom(node: FunctionCall, names: ReadonlySet<string>, context: RewriteContext): boolean {
	if (node.name === "lambda" || !node.args.length) return false;
	for (const argument of node.args) {
		if (argument.kind === "function") continue;
		if (argument.kind !== "identifier" || !names.has(nameOf(argument))) return false;
	}
	const found = context.findFunction(node.name);
	if (!found || found.deterministicInQuery === false) return false;
	return node.args.every((argument) => argument.kind !== "function" || followsFrom(argument, names, context));
}

/** `ORDER BY a, f(a)` → `ORDER BY a` */
export function removeFunctionsOfSortColumns(select: SelectQuery, context: RewriteContext): void {
	if (!select.orderBy || select.orderBy.some(({ withFill }) => withFill)) return;
	const names = new Set<string>();
	select.orderBy = select.orderBy.filter(({ expression }) => {
		if (expression.kind === "function" && names.size && followsFrom(expression, names, context)) return false;
		if (expression.kind === "identifier") names.add(nameOf(expression));
		return true;
	});
}

export interface SortOptions {
	readonly tables: readonly TableColumns[];
	/** Names of the columns in the sorting key of the table. */
	readonly sortingKey: readonly string[];
}

interface MonotonicChain {
	readonly column: Identifier;
	readonly type: DataType;
	readonly increasing: boolean;
}

/** `ORDER BY negate(a)` → `ORDER BY a DESC` */
export function removeMonotonicFunctions(select: SelectQuery, { tables, sortingKey }: SortOptions, context: RewriteContext): void {
	if (!select.orderBy || select.orderBy.some(({ withFill }) => withFill)) return;
	const grouped = new Set([...(select.groupBy ?? []), ...(select.groupingSets?.flat() ?? [])].map(treeKey));

	const chainOf = (node: FunctionCall): MonotonicChain | undefined => {
		const [argument] = node.args;
		if (node.args.length !== 1 || !argument) return undefined;
		let inner: MonotonicChain | undefined;
		if (argument.kind === "function") inner = chainOf(argument);
		else if (argument.kind === "identifier") {
			const position = argument.membership ?? chooseTableByColumn(argument, tables, true);
			const found = position === undefined ? undefined : tables[position]?.columns.find(({ name }) => name === shortName(argument));
			if (found) inner = { column: argument, type: found.type, increasing: true };
		}
		if (!inner || grouped.has(treeKey(node)) || isWindowCall(node) || isAggregateCall(node, context)) return undefined;
		const found = context.findFunction(node.name);
		if (!found) return undefined;
		const type = context.typeOf({ ...node, args: [{ kind: "identifier", parts: ["tmp"] }] }, [{ name: "tmp", type: inner.type }]);
		const change = found.monotonicity?.(inner.type, null, null, [{ name: "tmp", type: inner.type }]);
		if (!change) return undefined;
		return { column: inner.column, type, increasing: inner.increasing === change.increasing };
	};

	let isPrefix = true;
	select.orderBy.forEach((element, i) => {
		const { expression } = element;
		if (expression.kind !== "function") return;
		// Rows can be read in the order of the sorting key.
		if (columnName(expression) !== sortingKey[i]) isPrefix = false;
		if (isPrefix) return;
		const chain = chainOf(expression);
		if (!chain) return;
		element.expression = setAlias(cloneNode(chain.column), "");
		if (chain.increasing) return;
		// Nulls stay as great or small as they were, so they change the end.
		element.nullsLast ??= !element.descending;
		element.descending = !element.descending;
	});
}

/** Leaves the first of all elements with the same name. */
function unique<T>(list: T[], name: (element: T) => string | undefined): T[] {
	const seen = new Set<string>();
	return list.filter((element) => {
		const key = name(element);
		if (key === undefined) return true;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

export function removeDuplicatesInOrderBy(select: SelectQuery): void {
	const name = ({ expression, collation = "", withFill }: OrderByElement) =>
		withFill ? undefined : `${columnName(expression)}\0${collation}`;
	if (select.orderBy) select.orderBy = unique(select.orderBy, name);
}

export function removeDuplicatesInLimitBy(select: SelectQuery): void {
	if (select.limitBy) select.limitBy.by = unique(select.limitBy.by, columnName);
}

export function removeDuplicatesInUsing(select: SelectQuery): void {
	for (const element of select.from ?? []) {
		if (element.kind === "table" && element.join?.using) element.join.using = unique(element.join.using, aliasOrColumnName);
	}
}
