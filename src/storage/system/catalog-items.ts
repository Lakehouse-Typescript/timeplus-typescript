import type { QueryContext } from "../../interpreter/context.ts";
import type { Files } from "../files.ts";
import { MergeTreeTable } from "../mergetree/table.ts";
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

/** Tables that keep parts. */
export function* mergeTrees(context: QueryContext): Generator<MergeTreeTable, void> {
	for (const table of allTables(context)) if (table instanceof MergeTreeTable) yield table;
}

/** The place of a file or a folder as the file system has it. */
export const fullPath = ({ root = "" }: Files, path: string): string => `${root.replace(/\/$/, "")}/${path}`;
