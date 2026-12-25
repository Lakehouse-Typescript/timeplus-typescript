import { DbError } from "../../common/errors.ts";
import type { SelectQuery } from "../../parser/ast.ts";

const later = (): never => {
	throw new DbError("NOT_IMPLEMENTED", "rewrite");
};

/** Hands expressions of `WITH` down to all subqueries (`enable_global_with_statement`). */
export function applyWithAlias(_select: SelectQuery): void {
	later();
}

/** Puts the queries of `WITH name AS (…)` in place of their names, in `FROM`, behind `IN` and in table functions, also inside subqueries. */
export function applyWithSubquery(_select: SelectQuery): void {
	later();
}

/** Merges a plain subquery in `FROM` into the query around it (`unnest_subqueries`). */
export function unnestSubqueries(_select: SelectQuery): void {
	later();
}
