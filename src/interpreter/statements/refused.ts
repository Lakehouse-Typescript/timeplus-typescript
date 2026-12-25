import { DbError } from "../../common/errors.ts";
import type { BackupQuery, WatchQuery } from "../../parser/ast.ts";
import type { QueryContext } from "../context.ts";
import { registerStatement } from "../execute.ts";
import { findTable } from "../find-table.ts";
import { targetId } from "./common.ts";

/** Statements that are read and checked, but that no table can do. */

/** `WATCH` was made for kinds of views that are not there any more. */
export function watch(query: WatchQuery, context: QueryContext): never {
	const { catalog, currentDatabase, engine } = context;
	if (query.database !== undefined) catalog.getDatabase(query.database);
	const table = findTable(targetId(query, context), context);
	if (!table) throw new DbError("UNKNOWN_STREAM", `Stream ${query.database ?? currentDatabase}.${query.table} doesn't exist.`);
	const columns = table.metadata.columns.physical.map(({ name }) => name);
	engine.access?.checkSelect(table, columns, context);
	throw new DbError("NOT_IMPLEMENTED", `Method watch is not supported by storage ${table.engine}`);
}

registerStatement("watch", async (query, context) => watch(query, context));

async function refuseBackup({ kind }: BackupQuery): Promise<never> {
	const way = "stop the server and copy its data folder, see docs/operation.md";
	throw new DbError("NOT_IMPLEMENTED", `${kind.toUpperCase()} is not supported: ${way}`);
}

registerStatement("backup", refuseBackup);
registerStatement("restore", refuseBackup);
