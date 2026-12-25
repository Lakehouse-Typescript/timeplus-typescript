import { DbError } from "../../common/errors.ts";
import type { SelectQuery } from "../../parser/ast.ts";
import type { TableColumns } from "../tables.ts";

const later = (): never => {
	throw new DbError("NOT_IMPLEMENTED", "rewrite");
};

/**
 * Brings names such as `db.table.column` and `alias.column` into their short form and puts the columns in place of `*`, `t.*` and `COLUMNS(…)`.
 * `sourceColumns` are the names of all columns of the first table. `changelog`: the rows of the join have `_tp_delta`.
 */
export function translateQualifiedNames(
	_select: SelectQuery,
	_sourceColumns: ReadonlySet<string>,
	_tables: readonly TableColumns[],
	_changelog = false,
): void {
	later();
}
