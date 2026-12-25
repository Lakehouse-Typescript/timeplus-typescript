import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { SelectQuery } from "../../parser/index.ts";
import type { TableMetadata } from "../../storage/table.ts";
import type { Aliases, TableColumns } from "../tables.ts";
import type { Rewritable, RewriteContext } from "./context.ts";

const later = (): never => {
	throw new DbError("NOT_IMPLEMENTED", "rewrite");
};

/** What optimizers want to know about the tables of a query. */
export interface QueryTables {
	readonly tables: readonly TableColumns[];
	/** All columns that the first table can give, with subcolumns. */
	readonly sourceColumns: Header;
	/** Of the first table, if it is one and not a subquery. */
	readonly metadata?: TableMetadata | undefined;
	/** Subcolumns such as `s.size0` can be read. */
	readonly supportsSubcolumns?: boolean;
	/** The sorting key of the table says nothing about its rows, as with other servers. */
	readonly remote?: boolean;
}

/** `TreeOptimizer::apply` */
export function optimizeQuery(_select: SelectQuery, _tables: QueryTables, _context: RewriteContext): void {
	later();
}

/** Conditions with constant arguments and chains of `if`. */
export function optimizeConditions<T extends Rewritable>(_query: T, _aliases: Aliases, _context: RewriteContext): T {
	return later();
}

/** `count(1)`, `count(*)` and `sum(1)` are `count()` (`optimize_normalize_count_variants`). */
export function optimizeCounts(_query: Rewritable): void {
	later();
}

/** `a = 1 OR a = 2 OR a = 3` is `a IN (1, 2, 3)`. */
export function optimizeLogicalExpressions(_select: SelectQuery, _context: RewriteContext): void {
	later();
}

/** Moves conditions into subqueries of `FROM`. Gives back whether a subquery changed. */
export function pushPredicatesDown(_select: SelectQuery, _tables: readonly TableColumns[], _context: RewriteContext): boolean {
	return later();
}

export interface PrewhereOptions {
	/** Compressed size of each column in bytes. */
	readonly columnSizes: ReadonlyMap<string, number>;
	readonly metadata: TableMetadata;
	/** Names of the columns that the query reads. */
	readonly queriedColumns: readonly string[];
	/** Columns that may be used in `PREWHERE`; absent if all may. */
	readonly supportedColumns?: ReadonlySet<string> | undefined;
	readonly arrayJoin: ReadonlyMap<string, string>;
}

/** Moves cheap conditions from `WHERE` to `PREWHERE`. */
export function moveToPrewhere(_select: SelectQuery, _options: PrewhereOptions, _context: RewriteContext): void {
	later();
}
