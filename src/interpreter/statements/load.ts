import type { CreateQuery } from "../../parser/ast.ts";
import type { LocalCatalog } from "../../storage/local-catalog.ts";
import { makeColumns } from "../../storage/make-columns.ts";
import type { Table } from "../../storage/table.ts";
import type { QueryContext } from "../context.ts";
import { fetchTables } from "../fetch-tables.ts";
import { databaseOf } from "./common.ts";
import { buildTable, inheritedColumns } from "./create.ts";
import { dependenciesOf } from "./dependencies.ts";

/** Brings back the tables that were there when the engine was last stopped. */

async function loadTable(definition: CreateQuery, catalog: LocalCatalog, context: QueryContext): Promise<Table> {
	const { uuid } = definition;
	await fetchTables(definition, context);
	const id = { database: definition.database!, name: definition.table!, ...(uuid && { uuid }) };
	const list = definition.columns?.columns;
	const columns = list
		? await makeColumns(list, context, { attach: true, codec: (codec) => codec })
		: await inheritedColumns(definition, context);
	const table = await buildTable(
		{ ...definition, attach: true },
		id,
		databaseOf(catalog.getDatabase(id.database)).dataPath(id),
		columns,
		context,
	);
	catalog.attach(table);
	return table;
}

/** Views and the like come after what they are made of. */
const rank = ({ object }: CreateQuery): number => {
	if (object === "view") return 1;
	if (object === "dictionary") return 2;
	return object === "materialized_view" || object === "scheduled_materialized_view" ? 3 : 0;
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
			try {
				await table.shutdown();
			} catch (error) {
				fail(`${table.id.database}.${table.id.name}`, error);
			}
		}
	}
	return isComplete ? new Set(definitions.map(({ uuid }) => uuid ?? "")) : undefined;
}
