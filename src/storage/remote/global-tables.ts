import type { QueryContext } from "../../interpreter/context.ts";
import { isRowSource, setKey } from "../../interpreter/expression.ts";
import { inFunctions, type PreparedSets } from "../../interpreter/set.ts";
import { type TransferredRows, transferLimits } from "../../interpreter/transferred-rows.ts";
import { identifier, replaceDeep, replaceInSelect } from "../../interpreter/tree.ts";
import type { SelectQuery } from "../../parser/ast.ts";

/** Names that tables have on other servers, and their rows once the subqueries have run. */
export type GlobalTables = ReadonlyMap<string, TransferredRows>;

/**
 * Leaves subqueries behind `GLOBAL IN` to this server: other servers get their rows as tables, whose names take the place of the
 * subqueries. Changes the query.
 */
export function takeGlobalTables(query: SelectQuery, sets: PreparedSets | undefined, context: QueryContext): GlobalTables {
	const tables = new Map<string, TransferredRows>();
	const isAlwaysGlobal = context.settings.bool("prefer_global_in_and_join");
	replaceInSelect(query, (expression) =>
		replaceDeep(expression, (node) => {
			if (node.kind !== "function" || !inFunctions.has(node.name)) return node;
			if (!isAlwaysGlobal && !node.name.startsWith("global_")) return node;
			const [left, right] = node.args;
			if (!isRowSource(right!)) return { ...node, name: node.name.replace("global_", "") };
			const key = setKey(right);
			const rows = sets?.find(key)?.transfer(transferLimits(context.settings));
			if (!rows) return node;
			const name = key.replace("__set_", "_data_");
			tables.set(name, rows);
			return { ...node, args: [left!, identifier(name)] };
		}),
	);
	return tables;
}
