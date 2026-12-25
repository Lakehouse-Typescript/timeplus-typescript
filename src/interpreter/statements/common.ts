import type { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { Database, DatabaseChanges } from "../../storage/catalog.ts";
import { checkDropSize } from "../../storage/drop-limit.ts";
import { nameOf, nameWithUuid, type Table, type TableId } from "../../storage/table.ts";
import type { QueryContext } from "../context.ts";
import { type QueryResult, StaticRows } from "../execute.ts";

/** The result of a statement that gives no rows. */
export const nothing: Omit<QueryResult, "statement"> = { header: [] };

export function rowsOf(block: Block): Omit<QueryResult, "statement"> {
	const rows = StaticRows.of(block);
	return { header: rows.header, rows };
}

export { nameOf, nameWithUuid };

/** The part of a database that takes changes. */
export function databaseOf(database: Database): DatabaseChanges {
	if (database.changes) return database.changes;
	throw new DbError("NOT_IMPLEMENTED", `There is no CREATE STREAM query for Database${database.engine}`);
}

/** Finds the table that a statement names. Temporary ones come first if there is no database. */
export function targetId({ database, table }: { database?: string; table?: string }, { session, currentDatabase }: QueryContext): TableId {
	const name = table!;
	return { database: database ?? (session.temporaryTables.has(name) ? "" : currentDatabase), name };
}

/** Throws if other tables could not do without this one. Those of a database that goes as a whole do not count for each other. */
const isView = (table: Table | undefined): boolean => table?.inlineQuery !== undefined || table?.engine === "MaterializedView";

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
	throw new DbError("HAVE_DEPENDENT_OBJECTS", `Cannot drop or rename ${nameOf(id)}, because some tables depend on it: ${names}`);
}

/** Throws if the rows of a table are needed by others, or are so many that they are not removed by mistake. */
export function checkRemoval(table: Table, context: QueryContext): void {
	checkDependents(table, context);
	if (table.features.partitions) checkDropSize(table.id, table.totalBytes(context.settings) ?? 0, context);
}

/** Takes a table out of its database and removes its data. */
export async function dropTable(table: Table, context: QueryContext, wholeDatabase = false): Promise<void> {
	if (!table.definition && table.id.database === "system")
		throw new DbError("DATABASE_ACCESS_DENIED", `Cannot drop '${nameOf(table.id)}', which belongs to the server`);
	if (wholeDatabase) checkDependents(table, context, { wholeDatabase });
	else checkRemoval(table, context);
	const { catalog } = context;
	const changes = databaseOf(catalog.getDatabase(table.id.database));
	await table.shutdown(true);
	catalog.dependencies.remove(table.id);
	changes.remove(table.id.name);
	await table.drop();
}
