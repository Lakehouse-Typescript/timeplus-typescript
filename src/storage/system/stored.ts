import { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { randomUuid } from "../../common/uuid.ts";
import { type Engine, QueryContext, Session } from "../../interpreter/context.ts";
import type { CreateQuery } from "../../parser/ast.ts";
import { cloneNode, parseStatement, quoteString } from "../../parser/index.ts";
import { makeType } from "../../types/index.ts";
import { ColumnsDescription } from "../columns.ts";
import { createTable, findTableEngine } from "../engines/registry.ts";
import { RowsTable } from "../rows-table.ts";
import type { Table } from "../table.ts";
import { fullPath } from "./catalog-items.ts";
import { definitions } from "./definitions.ts";
import type { TableMaker } from "./system-table.ts";

/** Built-in tables that are made as a statement says: logs, and views. */

/** Columns as they are written. The statements are known to be right, so nothing is looked up or checked. */
function columnsOf({ columns }: CreateQuery): ColumnsDescription {
	return new ColumnsDescription(
		columns!.columns!.map(({ name, type, default: made, comment = "", codec }) => ({
			name,
			type: makeType(type!),
			defaultKind: made?.type,
			defaultExpression: made?.expression,
			comment,
			codec,
		})),
	);
}

/** Makes the table of a `CREATE` statement. */
export function makeStored(text: string, engine: Engine): Table {
	const query = parseStatement(text, { maxDepth: 0 }) as CreateQuery;
	const { database = "", table: name = "", storage } = query;
	const context = new QueryContext(new Session(engine), { internal: true });
	const columns = columnsOf(query);
	const engineName = storage?.engine?.name;
	if (engineName && !findTableEngine(engineName)) {
		// Nothing writes into the logs of streams yet.
		const id = { database, name, uuid: randomUuid() };
		const empty = Array.from(columns, ({ name: column, type }) => ({ name: column, type, column: type.columnOf([]) }));
		const table = new RowsTable(id, columns, new Block(empty, 0), engineName);
		table.definition = { ...query, uuid: id.uuid };
		return table;
	}
	const isKept = engineName !== undefined;
	const id = { database, name, ...(isKept && { uuid: randomUuid() }) };
	if (isKept) query.uuid = id.uuid!;
	const definition = cloneNode(query);
	const table = createTable({ query, id, path: `store/${id.uuid}`, columns, context, attach: false });
	if (table instanceof Promise) throw new DbError("LOGICAL_ERROR", `Table ${database}.${name} cannot be made at once`);
	table.definition = definition;
	void table.startup();
	return table;
}

/** Streams that read what the server writes about itself, and where that is if nobody says it. */
const logFiles: ReadonlyMap<string, string> = new Map([
	["proton_log", "log/proton-server.log"],
	["proton_err_log", "log/proton-server.err.log"],
]);

/** Makes `system.part_log` and the like. */
export function makeSystemTable(name: string, engine: Engine): Table {
	const usualFile = logFiles.get(name);
	if (usualFile === undefined) return makeStored(definitions[name]!, engine);
	const file = engine.services.server?.logFiles?.get(name) ?? fullPath(engine.files, usualFile);
	const start = file.lastIndexOf("/") + 1;
	const text = definitions[name]!.replace("'{log_file}'", () => quoteString(file.slice(start))).replace("'{log_dir}'", () =>
		quoteString(file.slice(0, start) || "./"),
	);
	return makeStored(text, engine);
}

const isSchemaView = (name: string): boolean => name === name.toUpperCase();

export function storedTables(engine: Engine): TableMaker[] {
	const known = engine.services.server?.logFiles;
	const isThere = (name: string): boolean => !known || !logFiles.has(name) || known.has(name);
	return Object.keys(definitions)
		.filter((name) => !isSchemaView(name) && isThere(name))
		.map((name) => [name, () => makeSystemTable(name, engine)]);
}

/** The views of the SQL standard. They are there twice, with names in capital letters and in small ones. */
export function schemaViews(engine: Engine, database: "INFORMATION_SCHEMA" | "information_schema"): TableMaker[] {
	const names = Object.keys(definitions).filter(isSchemaView);
	if (database === "INFORMATION_SCHEMA") return names.map((name) => [name, () => makeStored(definitions[name]!, engine)]);
	return names.map((name) => {
		const lower = name.toLowerCase();
		return [lower, () => makeStored(definitions[name]!.replace(`INFORMATION_SCHEMA.${name}`, `${database}.${lower}`), engine)];
	});
}
