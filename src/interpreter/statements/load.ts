import type { CreateQuery } from "../../parser/ast.ts";
import type { LocalCatalog } from "../../storage/local-catalog.ts";
import { makeColumns } from "../../storage/make-columns.ts";
import { UnrecoverablePart } from "../../storage/mergetree/part-store.ts";
import { withFolder } from "../../storage/remote-files.ts";
import { nameWithUuid, type Table, type TableId } from "../../storage/table.ts";
import { isMaterializedView } from "../../storage/view-kinds.ts";
import type { QueryContext } from "../context.ts";
import { fetchTables } from "../fetch-tables.ts";
import { databaseOf } from "./common.ts";
import { buildTable, inheritedColumns } from "./create.ts";
import { dependenciesOf } from "./dependencies.ts";

/** Brings back the tables that were there when the engine was last stopped. */

async function makeAgain(definition: CreateQuery, pathOf: (id: TableId) => string, context: QueryContext): Promise<Table> {
	const { uuid } = definition;
	await fetchTables(definition, context);
	const id = { database: definition.database!, name: definition.table!, ...(uuid && { uuid }) };
	const list = definition.columns?.columns;
	const columns = list
		? await makeColumns(list, context, { attach: true, codec: (codec) => codec })
		: await inheritedColumns(definition, context);
	return buildTable({ ...definition, attach: true }, id, pathOf(id), columns, context);
}

/** Makes a table from its definition again. It still has to start. */
export async function loadTable(definition: CreateQuery, catalog: LocalCatalog, context: QueryContext): Promise<Table> {
	const table = await makeAgain(definition, (id) => databaseOf(catalog.getDatabase(definition.database!)).dataPath(id), context);
	catalog.attach(table);
	return table;
}

/** Views and the like come after what they are made of. */
const rank = ({ object }: CreateQuery): number => {
	if (object === "view") return 1;
	if (object === "dictionary") return 2;
	return isMaterializedView(object) ? 3 : 0;
};

/**
 * Loads the tables of all databases, or those of one, where a table that cannot be read is an error. Otherwise one such table does not
 * keep the others away. Returns the uuids of all tables that have a definition, or undefined if there are some that nobody can read.
 */
export async function loadTables(
	catalog: LocalCatalog,
	context: QueryContext,
	database?: string,
): Promise<ReadonlySet<string> | undefined> {
	let isComplete = true;
	const fail = (what: string, error: unknown): void => context.engine.log("error", "loadTables", `Cannot attach ${what}: ${error}`);
	const onBroken = (path: string, error: unknown): void => {
		isComplete = false;
		fail(path, error);
	};
	const saved = catalog.savedTables(database, database === undefined ? onBroken : undefined);
	const definitions = [...saved].sort((a, b) => rank(a) - rank(b));
	const tables: Table[] = [];
	for (const definition of definitions) {
		try {
			tables.push(await loadTable(definition, catalog, context));
		} catch (error) {
			if (database !== undefined) throw error;
			if (error instanceof UnrecoverablePart) catalog.recordLoadError(definition.database!, definition.table!, error);
			fail(`${definition.database}.${definition.table}`, error);
		}
	}
	for (const table of tables) {
		catalog.dependencies.set(table.id, dependenciesOf(table.definition!, context));
		try {
			await table.startup();
		} catch (error) {
			if (database !== undefined) throw error;
			fail(`${table.id.database}.${table.id.name}`, error);
			catalog.forget(table);
			if (error instanceof UnrecoverablePart) catalog.recordLoadError(table.id.database, table.id.name, error);
			try {
				await table.shutdown();
			} catch (error) {
				fail(`${table.id.database}.${table.id.name}`, error);
			}
		}
	}
	return isComplete ? new Set(definitions.map(({ uuid }) => uuid ?? "")) : undefined;
}

/**
 * Removes the data of tables that were dropped before the program has ended, while queries still used them, and of those that were not made
 * to the end. `known` are the uuids of the tables that are there.
 */
export async function removeLeftovers(catalog: LocalCatalog, context: QueryContext, known: ReadonlySet<string>): Promise<void> {
	const { files, disks, log } = context.engine;
	for (const { path, id, definition } of catalog.leftovers()) {
		const { uuid } = id;
		const folder = `store/${uuid}`;
		try {
			if (!known.has(uuid)) {
				// The table knows best where its data are, but it may not be possible to make it again.
				const table = definition && (await makeAgain(definition, () => folder, context).catch(() => undefined));
				await table?.shutdown(true);
				await table?.drop();
				catalog.histories.remove(uuid);
				for (const disk of disks.all) if (!disk.isFixed) await withFolder([disk], folder, () => disk.files.remove(folder), true);
			}
			files.remove(path);
			log("information", "DatabaseCatalog", `Removed what was left of the table ${nameWithUuid(id)}`);
		} catch (error) {
			log("error", "DatabaseCatalog", `Cannot remove the data of the table ${nameWithUuid(id)}: ${error}`);
		}
	}
}
