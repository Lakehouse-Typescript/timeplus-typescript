import type { CreateQuery } from "../../parser/ast.ts";
import type { LocalCatalog } from "../../storage/local-catalog.ts";
import { makeColumns } from "../../storage/make-columns.ts";
import type { Table } from "../../storage/table.ts";
import type { QueryContext } from "../context.ts";
import { databaseOf } from "./common.ts";
import { buildTable, inheritedColumns } from "./create.ts";
import { dependenciesOf } from "./dependencies.ts";

/** Brings back the tables that were there when the engine was last stopped. */

async function loadTable(definition: CreateQuery, catalog: LocalCatalog, context: QueryContext): Promise<Table> {
	const { uuid } = definition;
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

/** Loads the tables of all databases, or those of one, where a table that cannot be read is an error. */
export async function loadTables(catalog: LocalCatalog, context: QueryContext, database?: string): Promise<void> {
	const definitions = [...catalog.savedTables(database)].sort((a, b) => rank(a) - rank(b));
	const tables: Table[] = [];
	for (const definition of definitions) {
		try {
			tables.push(await loadTable(definition, catalog, context));
		} catch (error) {
			if (database !== undefined) throw error;
			// One table that cannot be read must not keep the others away.
			context.engine.log("error", "loadTables", `Cannot attach ${definition.database}.${definition.table}: ${error}`);
		}
	}
	for (const table of tables) {
		catalog.dependencies.set(table.id, dependenciesOf(table.definition!, context));
		await table.startup();
	}
}
