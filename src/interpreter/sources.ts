import type { SelectUnion, TableExpression } from "../parser/ast.ts";
import { walk } from "../parser/index.ts";
import type { TableId } from "../storage/table.ts";
import { takesQuery } from "./rewrite/with.ts";

/**
 * The tables that a query reads from, each as often as it is there. The queries of `WITH` must be in their places already, and only
 * names with a database count.
 */
export function sourcesOf(select: SelectUnion): TableId[] {
	const sources: TableId[] = [];
	walk(select, (node) => {
		// Its query stands wherever the name was used.
		if (node.kind === "with_subquery") return false;
		if (node.kind !== "table_expression") return undefined;
		const { table, func } = node as TableExpression;
		let call = func;
		// The table can be deep inside, as in `tumble(table(events), 5s)`.
		while (call && takesQuery(call.name) && call.args[0]?.kind === "function") call = call.args[0];
		const argument = call && takesQuery(call.name) ? call.args[0] : undefined;
		const [name, database] = (table ?? (argument?.kind === "identifier" ? argument : undefined))?.parts.toReversed() ?? [];
		if (name !== undefined && database !== undefined) sources.push({ database, name });
		return undefined;
	});
	return sources;
}
