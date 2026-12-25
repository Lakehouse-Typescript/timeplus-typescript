import { DbError } from "../../common/errors.ts";
import type { Aliases } from "../tables.ts";
import type { Rewritable, RewriteContext } from "./context.ts";

const later = (): never => {
	throw new DbError("NOT_IMPLEMENTED", "rewrite");
};

export interface NormalizeOptions {
	/** Drop all aliases. */
	readonly ignoreAlias?: boolean;
	/** `x + 1 AS x` is fine in queries (the default), but not in the definition of a table. */
	readonly allowSelfAliases?: boolean;
	/** Leave parameters of the query as they are: the query is that of a view with parameters. */
	readonly keepParameters?: boolean;
}

/** `TreeRewriter::normalize`: names of functions, aliases in place of their names, positional arguments and so on. */
export function normalizeQuery<T extends Rewritable>(
	_query: T,
	_sourceColumns: ReadonlySet<string>,
	_context: RewriteContext,
	_options?: NormalizeOptions,
): { query: T; aliases: Aliases } {
	return later();
}

/** `legacy_column_name_of_tuple_literal` */
export function markLegacyTuples(_query: Rewritable): void {
	later();
}
