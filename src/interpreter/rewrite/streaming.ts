import { DbError } from "../../common/errors.ts";
import type { JoinKind, JoinStrictness, SelectQuery, Subquery, TableExpression } from "../../parser/ast.ts";
import type { TableColumns } from "../tables.ts";
import type { RewriteContext } from "./context.ts";

const later = (): never => {
	throw new DbError("NOT_IMPLEMENTED", "rewrite");
};

/** Whether a query joins, and whether it has aggregate or window functions. Subqueries do not count. */
export function analyzeShape(_select: SelectQuery, _context: RewriteContext): { join: boolean; aggregates: boolean } {
	return later();
}

/** Of the last join, with `join_default_strictness` filled in. */
export function joinKindAndStrictness(
	_select: SelectQuery,
	_context: RewriteContext,
): { type: JoinKind; strictness: JoinStrictness } | undefined {
	return later();
}

/** Throws if an interval of `EMIT` is not one. */
export function checkEmit(_select: SelectQuery): void {
	later();
}

/** Turns `EMIT … LAST 1h` into a condition on the event time or into a hopping window. */
export function applyEmitLast(_select: SelectQuery, _context: RewriteContext): void {
	later();
}

/** Streaming functions in place of others: `now` → `__streaming_now`, `count` → `__count_retract` for changelogs. */
export function substituteStreamingFunctions(
	_select: SelectQuery,
	_options: { readonly streaming: boolean; readonly changelog: boolean },
	_context: RewriteContext,
): { emitVersion: boolean } {
	return later();
}

/** Turns `lag(x) OVER (PARTITION BY id)` into `PARTITION BY id` of the query, and adds the keys to `GROUP BY` if there are aggregates. */
export function rewritePartitionBy(_select: SelectQuery, _context: RewriteContext): void {
	later();
}

/** `raw:a, raw:b` parse `raw` only once, with `json_values`. */
export function shareJsonValues(_select: SelectQuery): void {
	later();
}

/** `stream` → `(SELECT * FROM stream) AS stream`. Undefined if the table is a subquery already. */
export function rewriteAsSubquery(_table: TableExpression): Subquery | undefined {
	return later();
}

/** Makes a subquery emit a changelog. Gives back whether it was changed. */
export function rewriteAsChangelogSubquery(_table: TableExpression, _onlySubquery: boolean): boolean {
	return later();
}

/** True for `(SELECT * FROM stream EMIT CHANGELOG)`. */
export function isChangelogSubquery(_query: Subquery): boolean {
	return later();
}

export interface TrackChangesOptions {
	readonly tables: readonly TableColumns[];
	/** The left or right input has to come as a changelog. */
	readonly trackLeft: boolean;
	readonly trackRight: boolean;
	/** The query itself gives a changelog. */
	readonly changelogOutput: boolean;
	/** `*` of the only table has `_tp_delta`. */
	readonly changelogInput: boolean;
	readonly isSubquery: boolean;
}

/** Makes subqueries emit changelogs and adds `_tp_delta` to the result where it is needed. */
export function trackChanges(_select: SelectQuery, _options: TrackChangesOptions): { inputRewritten: boolean } {
	return later();
}

/** From where a stream is read because of a condition on `_tp_time` or `_tp_sn`. */
export interface SeekPoint {
	/** The expression as text, or `earliest`. */
	readonly text: string;
	readonly by: "time" | "sequence";
	/** Milliseconds since 1970, or a sequence number; -2 for the earliest. */
	readonly point: number;
}

/** Looks for conditions such as `_tp_time > '2023-01-01'` in `WHERE`. One result for each table. */
export function collectSeekPoints(
	_select: SelectQuery,
	_tables: readonly TableColumns[],
	_context: RewriteContext,
): (SeekPoint | undefined)[] {
	return later();
}
