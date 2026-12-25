import type { QueryContext } from "../../interpreter/context.ts";
import type { CreateQuery } from "../../parser/ast.ts";
import { formatNode } from "../../parser/index.ts";
import type { Database } from "../catalog.ts";
import { definitionText } from "../definition-text.ts";
import { policyNameOf } from "../disks/users.ts";
import type { KeyDescription, Table, TableId } from "../table.ts";
import { isMaterializedView } from "../view-kinds.ts";
import { fullPath, maySee } from "./catalog-items.ts";
import { type Cell, defineTable } from "./system-table.ts";

/** `system.tables` and `system.databases`. */

interface TableItem {
	readonly table: Table;
	/** Absent for temporary tables, of which only a few things are told. */
	readonly database?: Database;
	totalRows?: number | undefined;
}

/** The rows of a view that writes into another table are only counted there. */
const isFilling = ({ definition }: Table): boolean => isMaterializedView(definition?.object) && definition?.to !== undefined;

/** Nobody has to be there for a list of tables, so errors do not matter. */
async function countRows(items: readonly TableItem[], columns: ReadonlySet<string>, { settings }: QueryContext): Promise<void> {
	if (!columns.has("total_rows")) return;
	await Promise.all(
		items.map(async (item) => {
			if (!item.database || isFilling(item.table)) return;
			item.totalRows = await item.table.countRows(settings).catch(() => undefined);
		}),
	);
}

const isMaterialized = ({ engine }: Table): boolean => engine === "MaterializedView";

/** The rows of a view count as those of another table, even if that is part of the view. */
const hasOwnData = (table: Table): boolean => table.dataPath !== undefined && !isMaterialized(table);

/** Engines that count how often a table was changed. */
const versioned: ReadonlySet<string> = new Set(["Stream", "MaterializedView"]);
const isViewKind = (object: CreateQuery["object"] | undefined): boolean => object === "view" || isMaterializedView(object);
const isView = ({ definition, engine }: Table): boolean => isViewKind(definition?.object) || engine === "StorageAlert";

const keyText = (key: KeyDescription | undefined): string =>
	(key?.expressions ?? []).map((expression) => formatNode(expression)).join(", ");
const databasesOf = (ids: readonly TableId[]): string[] => ids.map(({ database }) => database);
const namesOf = (ids: readonly TableId[]): string[] => ids.map(({ name }) => name);

/** Tables that this one cannot be made without. Views are not checked until they are read. */
const needs = ({ table }: TableItem, { catalog }: QueryContext): readonly TableId[] =>
	isView(table) ? [] : catalog.dependencies.needs(table.id);

function dependents({ table, database }: TableItem, { catalog }: QueryContext, kind: "views" | "others"): TableId[] {
	if (!database) return [];
	return catalog.dependencies.dependents(table.id).filter((id) => {
		const found = catalog.find(id);
		return found !== undefined && isView(found) === (kind === "views");
	});
}

/** Text of `ENGINE = …` with all that belongs to it. */
function engineText({ definition }: Table): string {
	return definition?.storage && !isViewKind(definition.object) ? formatNode(definition.storage, { multiline: true }) : "";
}

/** Reads the files only for tables that are kept in them. */
function changeTime({ table, database }: TableItem, { engine: { files } }: QueryContext): number {
	const path = table.definition && database?.changes?.definitionPath(table.id.name);
	return path && files.exists(path) ? files.modified(path) : 0;
}

function metadataPath({ table, database }: TableItem, { engine: { files } }: QueryContext): string {
	const path = database?.changes?.definitionPath(table.id.name);
	return path ? fullPath(files, path) : "";
}

function dataPaths(item: TableItem, { engine: { files } }: QueryContext): Cell {
	const path = item.database && item.table.dataPath;
	if (path === undefined) return [];
	const places = item.table.storagePolicy?.disks.map((disk) => disk.files) ?? [files];
	return places.map((place) => `${fullPath(place, path)}/`);
}

function* tables(context: QueryContext): Generator<TableItem, void> {
	const seesAll = maySee(context, "SHOW TABLES");
	for (const database of context.catalog.databases()) {
		for (const name of database.tableNames()) {
			const table = database.table(name);
			if (table && (seesAll || maySee(context, "SHOW TABLES", database.name, name))) yield { table, database };
		}
	}
	for (const table of context.session.temporaryTables.values()) yield { table };
}

export const tableTables = [
	defineTable<TableItem>({
		name: "tables",
		listsTables: true,
		step: "ReadFromSystemTables",
		columns: {
			database: ["string", ({ database }) => database?.name],
			name: ["string", ({ table }) => table.id.name],
			uuid: ["uuid", ({ table }) => table.id.uuid],
			engine: ["string", ({ table }) => table.engine],
			is_temporary: ["uint8", ({ database }) => database === undefined],
			is_input: ["uint8", ({ table }) => table.definition?.input === true],
			data_paths: ["array(string)", dataPaths],
			metadata_path: ["string", metadataPath],
			metadata_modification_time: ["datetime", changeTime],
			dependencies_database: ["array(string)", (item, context) => databasesOf(dependents(item, context, "views"))],
			dependencies_table: ["array(string)", (item, context) => namesOf(dependents(item, context, "views"))],
			create_table_query: [
				"string",
				({ table, database }, context) => {
					if (!table.definition) return "";
					// Nobody has written down the statement of a table that another place makes up.
					const multiline = !database || database.changes !== undefined;
					return definitionText(table.definition, context.settings.bool("show_uuid"), { multiline });
				},
			],
			engine_full: ["string", ({ table, database }) => (database ? engineText(table) : table.engine)],
			mode: ["string", ({ table, database }) => (database && table.engine === "Stream" ? table.semantic : "")],
			as_select: ["string"],
			partition_key: [
				"string",
				({ table, database }) => (database && table.metadata.partitionKey ? formatNode(table.metadata.partitionKey.definition) : ""),
			],
			sorting_key: ["string", ({ table, database }) => database && keyText(table.metadata.sortingKey)],
			primary_key: ["string", ({ table, database }) => database && keyText(table.metadata.primaryKey)],
			sampling_key: [
				"string",
				({ table, database }) => (database && table.metadata.samplingKey ? formatNode(table.metadata.samplingKey.definition) : ""),
			],
			storage_policy: ["string", ({ table, database }) => (database && hasOwnData(table) ? policyNameOf(table) : "")],
			total_rows: ["nullable(uint64)", ({ totalRows }) => totalRows ?? null],
			total_bytes: [
				"nullable(uint64)",
				({ table, database }, context) => (isMaterialized(table) ? null : ((database && table.totalBytes(context.settings)) ?? null)),
			],
			lifetime_rows: ["nullable(uint64)", () => null],
			lifetime_bytes: ["nullable(uint64)", () => null],
			comment: ["string", ({ table, database }) => database && table.metadata.comment],
			has_own_data: ["uint8", ({ table, database }) => database && hasOwnData(table)],
			loading_dependencies_database: ["array(string)", (item, context) => databasesOf(needs(item, context))],
			loading_dependencies_table: ["array(string)", (item, context) => namesOf(needs(item, context))],
			loading_dependent_database: ["array(string)", (item, context) => databasesOf(dependents(item, context, "others"))],
			loading_dependent_table: ["array(string)", (item, context) => namesOf(dependents(item, context, "others"))],
			schema_version: ["int32", ({ table, database }) => database && (versioned.has(table.engine) ? table.metadata.version : 1)],
			read_bytes: ["uint64"],
			read_rows: ["uint64"],
			written_bytes: ["uint64"],
			written_rows: ["uint64"],
		},
		aliases: { table: ["string", "name"] },
		filterBy: ["database", "name", "table", "uuid", "engine", "is_temporary"],
		items: tables,
		prepare: countRows,
	}),
	defineTable<Database>({
		name: "databases",
		columns: {
			name: ["string", (database) => database.name],
			engine: ["string", (database) => database.engine],
			data_path: [
				"string",
				(database, context) => `${fullPath(context.engine.files, database.changes?.hasUuids ? "store" : "")}/`.replace(/\/\/$/, "/"),
			],
			metadata_path: [
				"string",
				(database, context) => (database.changes?.hasUuids ? `${fullPath(context.engine.files, `store/${database.uuid}`)}/` : ""),
			],
			uuid: ["uuid", (database) => database.uuid],
			comment: ["string", (database) => database.comment],
		},
		aliases: { database: ["string", "name"] },
		items: (context) => [...context.catalog.databases()].filter(({ name }) => maySee(context, "SHOW DATABASES", name)),
	}),
];
