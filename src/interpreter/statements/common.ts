import type { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { Statement } from "../../parser/ast.ts";
import { backQuote, parseStatement } from "../../parser/index.ts";
import type { Database, DatabaseChanges } from "../../storage/catalog.ts";
import { checkDropSize } from "../../storage/drop-limit.ts";
import { droppedPath } from "../../storage/former-tables.ts";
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

/** Whether a table counts as a stream. A view does if its query never ends, and a materialized one always. */
export async function isStreaming(table: Table, context: QueryContext): Promise<boolean> {
	if (table.engine === "View") return (await table.facts(context)).streaming;
	return table.engine === "MaterializedView" || (table.features.streaming ?? false);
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

const isView = (table: Table | undefined): boolean =>
	table?.inlineQuery !== undefined || table?.engine === "MaterializedView" || table?.engine === "StorageAlert";

/** Throws if other tables could not do without this one. Those of a database that goes as a whole do not count for each other. */
export function checkDependents(
	{ id }: Table,
	{ catalog, settings }: QueryContext,
	{ wholeDatabase = false, verb = "drop" }: { wholeDatabase?: boolean; verb?: "drop" | "rename" } = {},
): void {
	const counts = (dependent: TableId): boolean =>
		settings.bool(isView(catalog.find(dependent)) ? "enable_dependency_check" : "check_table_dependencies");
	const others = catalog.dependencies.dependents(id).filter(({ database }) => !wholeDatabase || database !== id.database);
	const dependents = others.filter(counts);
	if (dependents.length === 0) return;
	const views = dependents.filter((dependent) => isView(catalog.find(dependent)));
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

/** Waits until no other query uses a table, but no longer than the setting says, where 0 means for ever. */
export async function lockTable(table: Table, { root, settings, abort }: QueryContext): Promise<void> {
	const milliseconds = settings.number("lock_acquire_timeout") * 1000;
	const isFree = await table.users.whenFree({ except: root, milliseconds: milliseconds || undefined, signal: abort.signal });
	if (isFree) return;
	root.checkCancelled();
	const what = `WRITE locking attempt on "${nameWithUuid(table.id)}" has timed out! (${milliseconds}ms)`;
	throw new DbError("DEADLOCK_AVOIDED", `${what} Possible deadlock avoided. Client should retry.`);
}

/**
 * Ends the work of a table that is about to go. If its files are found by its name, nobody may read them then, since they move or make
 * room for those of the next table.
 */
export async function endTable(table: Table, { hasUuids }: DatabaseChanges, context: QueryContext, isDropped = false): Promise<void> {
	// Queries that wait for new rows of a stream only end with it.
	if (!hasUuids && table.engine !== "Stream") await lockTable(table, context);
	await table.shutdown(isDropped);
	if (hasUuids) return;
	await lockTable(table, context);
	await table.whenUnread();
}

/**
 * Takes a table out of its database and removes its data. Queries that use it go on: the data stay until the last of them is over if a new
 * table with the same name does not need their place, and otherwise the table is only dropped then.
 */
export async function dropTable(table: Table, context: QueryContext, wholeDatabase = false): Promise<void> {
	if (!table.definition && table.id.database === "system")
		throw new DbError("DATABASE_ACCESS_DENIED", `Cannot drop '${nameOf(table.id)}', which belongs to the server`);
	if (wholeDatabase) checkDependents(table, context, { wholeDatabase });
	else checkRemoval(table, context);
	const { catalog } = context;
	const { id } = table;
	const changes = databaseOf(catalog.getDatabase(id.database), "DROP TABLE");
	await endTable(table, changes, context, true);
	catalog.dependencies.remove(id);
	await changes.remove(id.name, changes.hasUuids ? droppedPath(id) : undefined);
	await (changes.hasUuids ? catalog.former.drop(table, context) : table.drop());
}
