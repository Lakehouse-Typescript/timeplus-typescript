import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { addDefaultDatabase } from "../../interpreter/default-database.ts";
import { applyWithAlias, applyWithSubquery } from "../../interpreter/rewrite/index.ts";
import type { SelectUnion, TableExpression } from "../../parser/ast.ts";
import { cloneNode, walk } from "../../parser/index.ts";
import type { TableId } from "../table.ts";
import { ViewTable } from "../view.ts";
import { plainMetadata } from "./plain-metadata.ts";
import { registerTableEngine } from "./registry.ts";

function checkQuery({ queries }: SelectUnion): void {
	for (const query of queries) {
		if (query.kind !== "select") continue;
		const tables = query.from ?? [];
		if (query.prewhere || tables.some((table) => table.kind === "table" && (table.table.final || table.table.sample))) {
			const message = "MATERIALIZED VIEW cannot have PREWHERE, SAMPLE or FINAL.";
			throw new DbError("QUERY_IS_NOT_SUPPORTED_IN_MATERIALIZED_VIEW", message);
		}
		for (const table of tables) if (table.kind === "table" && table.table.subquery) checkQuery(table.table.subquery.query);
	}
}

/** The query of a view as it is run: with the parts of `WITH` where they are used, and databases for all tables. */
export function viewQuery(select: SelectUnion, id: TableId, engine: string, context: QueryContext): SelectUnion {
	const query = cloneNode(select);
	const withAliases = context.settings.bool("enable_global_with_statement");
	for (const one of query.queries) {
		if (one.kind !== "select") continue;
		if (withAliases) applyWithAlias(one);
		applyWithSubquery(one);
	}
	checkQuery(query);
	addDefaultDatabase(query, context.currentDatabase, context);
	walk(query, (node) => {
		if (node.kind !== "table_expression") return undefined;
		const [name, database] = (node as TableExpression).table?.parts.toReversed() ?? [];
		if (name !== id.name || database !== id.database) return undefined;
		throw new DbError("INCORRECT_QUERY", `${engine} ${id.database}.${id.name} cannot select from itself`);
	});
	return query;
}

registerTableEngine("View", {
	features: {},
	create({ id, query, context, ...rest }) {
		const select = query.select && viewQuery(query.select, id, "View", context);
		return new ViewTable(id, { ...plainMetadata({ query, context, ...rest }), ...(select && { select }) });
	},
});
