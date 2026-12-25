import type { NameAndType } from "../common/block.ts";
import type { Expression } from "../parser/ast.ts";
import type { StorageSemantic } from "../storage/table.ts";

/** How a query names one of its tables. Empty strings stand for what is not there. */
export interface TableAlias {
	database: string;
	table: string;
	alias: string;
}

/** A table of `FROM` with its columns, for finding out what a name means. */
export interface TableColumns {
	table: TableAlias;
	/** What `*` stands for. */
	columns: readonly NameAndType[];
	/** Columns that can be asked for by name only: materialized, alias and virtual ones. */
	hidden: readonly NameAndType[];
	/** Shown by `*` only with `asterisk_include_alias_columns`. */
	alias: readonly NameAndType[];
	/** Shown by `*` only with `asterisk_include_materialized_columns`. */
	materialized: readonly NameAndType[];
	/** What the rows of the table mean if it is read as a stream. */
	semantic?: { storage: StorageSemantic; streaming: boolean } | undefined;
}

export type Aliases = Map<string, Expression>;

/** The text in front of the columns of a table: its alias, or `db.table` or `table`, with a dot. */
export function tablePrefix({ database, table, alias }: TableAlias, dot = true): string {
	const name = alias || (database && table ? `${database}.${table}` : table);
	return name && dot ? `${name}.` : name;
}
