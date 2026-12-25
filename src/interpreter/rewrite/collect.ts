import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { Expression, FunctionCall, SelectQuery } from "../../parser/ast.ts";
import type { ColumnsDescription } from "../../storage/columns.ts";
import type { Aliases } from "../tables.ts";
import type { Rewritable, RewriteContext } from "./context.ts";

const later = (): never => {
	throw new DbError("NOT_IMPLEMENTED", "rewrite");
};

/** The columns that a query needs. */
export interface RequiredColumns {
	readonly names: ReadonlySet<string>;
	/** How often a name is used. */
	count(name: string): number;
	readonly hasJoin: boolean;
	readonly hasArrayJoin: boolean;
}

export function collectRequiredColumns(_query: Rewritable): RequiredColumns {
	return later();
}

/** The names of `ARRAY JOIN`: what is joined and what it is called afterwards. */
export interface ArrayJoinNames {
	readonly aliasToName: Map<string, string>;
	readonly nameToAlias: Map<string, string>;
	/** From the name of a resulting column to the array it is made of. */
	readonly resultToSource: Map<string, string>;
}

/** Empty maps if the query has no `ARRAY JOIN`. */
export function collectArrayJoin(_select: SelectQuery, _aliases: Aliases, _sourceColumns: Header): ArrayJoinNames {
	return later();
}

/** The aggregate functions of a query, each once. Throws if one is where it must not be. */
export function collectAggregates(_query: Rewritable, _context: RewriteContext): FunctionCall[] {
	return later();
}

/** The window functions of a query, each once. Throws if one is where it must not be. */
export function collectWindowFunctions(_select: SelectQuery, _context: RewriteContext): FunctionCall[] {
	return later();
}

/** Throws if there is an aggregate function in an expression. `where` is text such as `in WHERE`. */
export function assertNoAggregates(_node: Expression, _where: string, _context: RewriteContext): void {
	later();
}

export function assertNoWindows(_node: Expression, _where: string, _context: RewriteContext): void {
	later();
}

/** Finds the outermost expressions that need the result of a window function, and sets {@link FunctionCall.afterWindow} in them. */
export function markAfterWindow(_query: Rewritable): FunctionCall[] {
	return later();
}

/** Gives columns of the result with the same name different ones: `a`, `a_1`, … */
export function renameDuplicatedColumns(_select: SelectQuery): void {
	later();
}

/** Drops columns of the result that nobody asks for. */
export function removeUnneededColumns(
	_select: SelectQuery,
	_required: readonly string[],
	_removeDuplicates: boolean,
	_context: RewriteContext,
): void {
	later();
}

/**
 * Puts the expressions of `ALIAS` columns in place of their names (`optimize_respect_aliases`), except in `ON` and `USING`.
 * Gives back whether anything changed.
 */
export function replaceAliasColumns(
	_query: Rewritable,
	_columns: ColumnsDescription,
	_arrayJoin: ArrayJoinNames,
	_context: RewriteContext,
): boolean {
	return later();
}
