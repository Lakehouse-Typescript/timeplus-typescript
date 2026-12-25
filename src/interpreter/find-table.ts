import { DbError } from "../common/errors.ts";
import type { FunctionCall, Identifier } from "../parser/ast.ts";
import { formatNode } from "../parser/index.ts";
import type { Table, TableId } from "../storage/table.ts";
import { getTableFunction } from "../storage/table-functions/registry.ts";
import type { QueryContext } from "./context.ts";

/** Which table a name means. Temporary tables come first if there is no database. */
export function resolveTableId({ parts }: Identifier, context: QueryContext): TableId {
	if (parts.length > 2) throw new DbError("SYNTAX_ERROR", `Invalid stream name: ${parts.join(".")}`);
	const [name, database] = [parts.at(-1)!, parts.at(-2)];
	return { database: database ?? (context.session.temporaryTables.has(name) ? "" : context.currentDatabase), name };
}

export function findTable(id: TableId, context: QueryContext): Table | undefined {
	return id.database === "" ? context.session.temporaryTables.get(id.name) : context.catalog.find(id);
}

export function getTable(id: TableId, context: QueryContext): Table {
	return (id.database === "" ? context.session.temporaryTables.get(id.name) : undefined) ?? context.catalog.get(id);
}

/** Runs a table function, once for all places of a query that call it in the same way. */
export async function runTableFunction(call: FunctionCall, context: QueryContext): Promise<Table> {
	const key = formatNode(call);
	const known = context.tableFunctions.get(key);
	if (known) return known;
	let definition: ReturnType<typeof getTableFunction>;
	try {
		definition = getTableFunction(call.name);
	} catch (error) {
		if (error instanceof DbError && error.codeName === "UNKNOWN_FUNCTION") error.addMessage(" or incorrect parameterized view");
		throw error;
	}
	const table = await definition.execute(call, context);
	context.tableFunctions.set(key, table);
	return table;
}
