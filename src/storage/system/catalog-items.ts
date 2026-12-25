import type { QueryContext } from "../../interpreter/context.ts";
import type { Files } from "../files.ts";
import { MaterializedViewTable } from "../matview/table.ts";
import { MergeTreeTable } from "../mergetree/table.ts";
import { StreamTable } from "../stream/table.ts";
import type { Table } from "../table.ts";

/** All tables, by the names of their databases and by their own names. */
export function* allTables({ catalog }: QueryContext): Generator<Table, void> {
	for (const database of catalog.databases()) {
		for (const name of database.tableNames()) {
			const table = database.table(name);
			if (table) yield table;
		}
	}
}

/** Whether the user may see something. */
export const maySee = (context: QueryContext, rights: string, database?: string, table?: string): boolean =>
	context.engine.access?.may(context, { rights, database, table }) ?? true;

/** Tables that the user may see. */
export function* visibleTables(context: QueryContext): Generator<Table, void> {
	const seesAll = maySee(context, "SHOW TABLES");
	for (const table of allTables(context)) {
		if (seesAll || maySee(context, "SHOW TABLES", table.id.database, table.id.name)) yield table;
	}
}

export const isMergeTree = (table: Table | undefined): table is MergeTreeTable => table instanceof MergeTreeTable;

/** The tables with the parts of a table: only itself, those of the shards of a stream, or none. */
export function mergeTreesOf(table: Table | undefined): readonly MergeTreeTable[] {
	if (table instanceof MaterializedViewTable) return mergeTreesOf(table.inner);
	if (table instanceof StreamTable) return table.shards.flatMap(({ storage }) => storage ?? []);
	return isMergeTree(table) ? [table] : [];
}

/** The tables that keep parts, out of all that the user may see. */
export function* mergeTrees(context: QueryContext, tables = visibleTables(context)): Generator<MergeTreeTable, void> {
	for (const table of tables) yield* mergeTreesOf(table);
}

/** The place of a file or a folder as the file system has it. */
export const fullPath = ({ root = "" }: Files, path: string): string => `${root.replace(/\/$/, "")}/${path}`;
