import type { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { Statement } from "../../parser/ast.ts";
import { backQuote, parseStatement } from "../../parser/index.ts";
import type { Database, DatabaseChanges } from "../../storage/catalog.ts";
import { checkDropSize } from "../../storage/drop-limit.ts";
import { mergeTreesOf } from "../../storage/system/catalog-items.ts";
import { nameOf, nameWithUuid, type Table, type TableId } from "../../storage/table.ts";
import type { QueryContext } from "../context.ts";
import { executeStatement, type QueryResult, StaticRows } from "../execute.ts";

/** The result of a statement that gives no rows. */
export const nothing: Omit<QueryResult, "statement"> = { header: [] };

export function rowsOf(block: Block): Omit<QueryResult, "statement"> {
	const rows = StaticRows.of(block);
	return { header: rows.header, rows };
}

export { nameOf, nameWithUuid };

/** Runs a query on behalf of another statement. */
export async function runInstead(sql: string, context: QueryContext): Promise<Omit<QueryResult, "statement" | "format">> {
	const statement: Statement = parseStatement(sql, { maxDepth: 0 });
	const { header, rows } = await executeStatement(statement, context.child());
	return { header, ...(rows && { rows }) };
}

/** The part of a database that takes changes. */
export function databaseOf(database: Database, query = "CREATE STREAM"): DatabaseChanges {
	if (database.changes) return database.changes;
	const { engine } = database;
	const isRename = query === "RENAME";
	throw new DbError(
		"NOT_IMPLEMENTED",
		isRename ? `${engine}: renameTable() is not supported` : `There is no ${query} query for Database${engine}`,
	);
}

/** The error for a table whose definition nobody has. */
export function noDefinition({ engine, name: database }: Database, name: string): DbError {
	return engine === "Memory"
		? new DbError("UNKNOWN_STREAM", `There is no metadata of stream ${name} in database ${database}`)
		: new DbError("CANNOT_GET_CREATE_STREAM_QUERY", `Stream ${backQuote(name)} doesn't exist`);
}

/** Whether a query of the table never ends. For a view that depends on its own query. */
export async function isStreaming(table: Table, context: QueryContext): Promise<boolean> {
	return table.engine === "View" ? (await table.facts(context)).streaming : (table.features.streaming ?? false);
}

/** Throws if a table is on disks whose files stay as they were written. */
export function checkWritable({ storagePolicy }: Table): void {
	if (storagePolicy?.disks.every(({ isFixed }) => isFixed)) throw new DbError("STREAM_IS_READ_ONLY", "Stream is read-only");
}

/** Finds the table that a statement names. Temporary ones come first if there is no database. */
export function targetId({ database, table }: { database?: string; table?: string }, { session, currentDatabase }: QueryContext): TableId {
	const name = table!;
	return { database: database ?? (session.temporaryTables.has(name) ? "" : currentDatabase), name };
}

/** Throws if other tables could not do without this one. Those of a database that goes as a whole do not count for each other. */
const isView = (table: Table | undefined): boolean =>
	table?.inlineQuery !== undefined || table?.engine === "MaterializedView" || table?.engine === "StorageAlert";

export function checkDependents(
	{ id }: Table,
	{ catalog, settings }: QueryContext,
	{ wholeDatabase = false, verb = "drop" }: { wholeDatabase?: boolean; verb?: "drop" | "rename" } = {},
): void {
	if (!settings.bool("enable_dependency_check") && !settings.bool("check_table_dependencies")) return;
	const dependents = catalog.dependencies.dependents(id).filter(({ database }) => !wholeDatabase || database !== id.database);
	if (dependents.length === 0) return;
	const views = settings.bool("enable_dependency_check") ? dependents.filter((dependent) => isView(catalog.find(dependent))) : [];
	if (views.length > 0) {
		const names = views.map((view) => nameWithUuid(catalog.find(view)!.id)).join(", ");
		throw new DbError("HAVE_DEPENDENT_OBJECTS", `Cannot ${verb} '${nameWithUuid(id)}', because some views depend on it: ${names}`);
	}
	const names = dependents.map((dependent) => nameOf(dependent)).join(", ");
	throw new DbError("HAVE_DEPENDENT_OBJECTS", `Cannot drop or rename ${nameWithUuid(id)}, because some tables depend on it: ${names}`);
}

/** Throws if the rows of a table are needed by others, or are so many that they are not removed by mistake. */
export function checkRemoval(table: Table, context: QueryContext): void {
	checkDependents(table, context);
	if (!table.features.partitions) return;
	for (const parts of mergeTreesOf(table)) checkDropSize(table.id, parts.totalBytes(), "stream", context);
}

/** Takes a table out of its database and removes its data. */
export async function dropTable(table: Table, context: QueryContext, wholeDatabase = false): Promise<void> {
	if (!table.definition && table.id.database === "system")
		throw new DbError("DATABASE_ACCESS_DENIED", `Cannot drop '${nameOf(table.id)}', which belongs to the server`);
	if (wholeDatabase) checkDependents(table, context, { wholeDatabase });
	else checkRemoval(table, context);
	const { catalog } = context;
	const changes = databaseOf(catalog.getDatabase(table.id.database), "DROP TABLE");
	await table.shutdown(true);
	catalog.dependencies.remove(table.id);
	await changes.remove(table.id.name);
	await table.drop();
}
