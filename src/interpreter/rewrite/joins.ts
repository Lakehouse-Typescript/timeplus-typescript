import { DbError } from "../../common/errors.ts";
import type { SelectQuery } from "../../parser/ast.ts";
import type { Aliases, TableColumns } from "../tables.ts";
import type { RewriteContext } from "./context.ts";

const later = (): never => {
	throw new DbError("NOT_IMPLEMENTED", "rewrite");
};

/** True if {@link joinsToSubqueries} has something to do: more than one join. */
export function needsJoinRewrite(_select: SelectQuery): boolean {
	return later();
}

/** Turns `a JOIN b JOIN c` into `(SELECT … FROM a JOIN b) JOIN c`. `tables` are all tables of the query in order. */
export function joinsToSubqueries(
	_select: SelectQuery,
	_tables: readonly TableColumns[],
	_aliases: Aliases,
	_context: RewriteContext,
): void {
	later();
}

/** Turns `a CROSS JOIN b WHERE a.x = b.x` into an inner join (`cross_to_inner_join_rewrite`). */
export function crossToInnerJoin(
	_select: SelectQuery,
	_tables: readonly TableColumns[],
	_aliases: Aliases,
	_context: RewriteContext,
): void {
	later();
}

/** Fills in `join_default_strictness` and `any_join_distinct_right_table_keys`. */
export function resolveJoinStrictness(_select: SelectQuery, _context: RewriteContext): void {
	later();
}
