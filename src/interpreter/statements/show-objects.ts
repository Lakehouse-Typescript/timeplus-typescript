import { Block, type Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { requireSchemaFormat } from "../../formats/registry.ts";
import type { ShowCreateObjectQuery, ShowCreateQuery, ShowQuery } from "../../parser/ast.ts";
import { backQuoteIfNeeded, formatNode, parseStatement, quoteString } from "../../parser/index.ts";
import type { DefinitionHistory, DefinitionVersion } from "../../storage/definition-history.ts";
import { definitionText } from "../../storage/definition-text.ts";
import { fullPath } from "../../storage/system/catalog-items.ts";
import { type Cell, cellValue } from "../../storage/system/system-table.ts";
import type { TableId } from "../../storage/table.ts";
import { filterBlock } from "../../storage/virtual-filter.ts";
import { parseType, types } from "../../types/index.ts";
import type { QueryContext } from "../context.ts";
import { registerStatement } from "../execute.ts";
import { resolveExpressions } from "../resolve.ts";
import { QueryRewriteContext } from "../rewrite-context.ts";
import { type StoredKind, type StoredObject, storedObjects } from "../stored-objects.ts";
import { rowsOf } from "./common.ts";

const time = parseType("datetime64(3, 'UTC')");

const objectColumns = {
	name: types.string,
	type: types.string,
	uuid: types.string,
	language: types.string,
	version: types.uint32,
	status: types.uint32,
	last_modified: time,
	last_modified_by: types.string,
	created: time,
	created_by: types.string,
} as const;

type ObjectColumn = keyof typeof objectColumns;

const versionColumns = ["last_modified", "last_modified_by", "created", "created_by"] as const;

/** The columns of each kind, and those with the setting `verbose`. */
const columnsOfKinds: Readonly<Record<Exclude<StoredKind, "disk">, readonly [short: ObjectColumn[], verbose: ObjectColumn[]]>> = {
	function: [["name", "type", "language"], []],
	format_schema: [
		["name", "type"],
		["version", ...versionColumns],
	],
	alert: [
		["name", "uuid"],
		["version", ...versionColumns],
	],
	task: [
		["name", "uuid"],
		["version", "status", ...versionColumns],
	],
};

function blockOf(header: Header, rows: readonly (readonly Cell[])[]): Block {
	return new Block(
		header.map((column, i) => ({ ...column, column: column.type.columnOf(rows.map((row) => cellValue(row[i], column.type))) })),
		rows.length,
	);
}

function cellsOf({ name, type, language = "", status = 0, history }: StoredObject): Readonly<Record<ObjectColumn, Cell>> {
	const { version, modified, modifiedBy } = history!.versions.at(-1)!;
	return {
		name,
		type,
		uuid: type,
		language,
		version,
		status,
		last_modified: modified,
		last_modified_by: modifiedBy,
		created: history!.created,
		created_by: history!.createdBy,
	};
}

/** The database of alerts and tasks. */
function databaseOf(name: string | undefined, { catalog, currentDatabase }: QueryContext): string {
	if (name !== undefined && !catalog.database(name)) throw new DbError("UNKNOWN_DATABASE", `Database ${name} does not exist`);
	return name ?? currentDatabase;
}

/** The rows of a block that `WHERE` lets through. */
async function filtered(block: Block, { where }: ShowQuery, context: QueryContext): Promise<Block> {
	if (!where) return block;
	const options = { project: true, text: formatNode(where) };
	const { actions } = await resolveExpressions([where], block.header, context, new QueryRewriteContext(context), options);
	return filterBlock(block, actions, context);
}

/** `SHOW FUNCTIONS`, `SHOW FORMAT SCHEMAS`, `SHOW ALERTS` and `SHOW TASKS`. */
export async function showObjects(kind: Exclude<StoredKind, "disk">, query: ShowQuery, context: QueryContext): Promise<Block> {
	const database = kind === "alert" || kind === "task" ? databaseOf(query.from || undefined, context) : undefined;
	const [short, verbose] = columnsOfKinds[kind];
	const names = context.settings.bool("verbose") ? [...short, ...verbose] : short;
	const objects = storedObjects(kind, context).filter((object) => {
		return object.history && object.database === database && (!query.schemaType || object.type === query.schemaType);
	});
	const rows = objects.map(cellsOf).map((cells) => names.map((name) => cells[name]));
	const block = blockOf(
		names.map((name) => ({ name, type: objectColumns[name] })),
		rows,
	);
	return filtered(block, query, context);
}

// SHOW CREATE

const notFound = "error_code=674 error_message='NotFound: '";

function unknownObject({ object, name, schemaType }: ShowCreateObjectQuery, database: string | undefined, allVersions: boolean): DbError {
	switch (object) {
		case "disk":
			return new DbError("UNKNOWN_DISK", `Disk '${name}' doesn't exist`);
		case "format_schema":
			return new DbError("UNKNOWN_FORMAT_SCHEMA", `Format schema ${name}${schemaType ? ` of type ${schemaType}` : ""} doesn't exists`);
		case "function": {
			const action = allVersions ? "read all versions" : "get";
			return new DbError("RESOURCE_NOT_FOUND", `Failed to ${action} UserDefined function '${name}', ${notFound}`);
		}
		case "alert":
			return new DbError("RESOURCE_NOT_FOUND", `Failed to load alert ${name} in database ${database}, error=${notFound}`);
		case "task":
			return new DbError("RESOURCE_NOT_FOUND", `Failed to load task ${name} in database ${database}, error={${notFound}}`);
	}
}

const statementHeader: Header = [{ name: "statement", type: types.string }];
const versionHeader: Header = [
	...statementHeader,
	...(["version", ...versionColumns] as const).map((name) => ({ name, type: objectColumns[name] })),
];

const versionRow = ({ created, createdBy }: DefinitionHistory, { statement, version, modified, modifiedBy }: DefinitionVersion): Cell[] => [
	statement,
	version,
	modified,
	modifiedBy,
	created,
	createdBy,
];

registerStatement("show_create_object", async (query, context) => {
	const { object, name, schemaType } = query;
	const database = object === "alert" || object === "task" ? databaseOf(query.database, context) : undefined;
	if (object === "format_schema" && schemaType) requireSchemaFormat(schemaType);
	const allVersions = context.settings.bool("show_multi_versions") && object !== "disk";
	const found = storedObjects(object, context).filter((stored) => {
		if (object === "format_schema" && stored.statement === undefined) return false;
		return stored.name === name && stored.database === database && (!schemaType || stored.type === schemaType);
	});
	if (found.length > 1) {
		throw new DbError("AMBIGUOUS_FORMAT_SCHEMA", `Multiple format schemas with name \`${name}\` exists, please specify TYPE`);
	}
	const [stored] = found;
	if (!stored) {
		if (object !== "disk" || name !== "default") throw unknownObject(query, database, allVersions);
		const path = fullPath(context.engine.files, "");
		return rowsOf(blockOf(statementHeader, [[`CREATE DISK \`default\`(type = local, path = ${quoteString(path)})`]]));
	}
	const { history, statement = history?.versions.at(-1)?.statement } = stored;
	if (!allVersions) return rowsOf(blockOf(statementHeader, [[statement]]));
	if (!history) {
		const names = `schema_name=${name} schema_type=${stored.type}`;
		throw new DbError("RESOURCE_NOT_FOUND", `Failed to read all versions of format schema ${names} ${notFound}`);
	}
	const header = object === "function" ? versionHeader.slice(0, 2) : versionHeader;
	const rows = history.versions.toReversed().map((version) => versionRow(history, version));
	return rowsOf(blockOf(header, rows));
});

/** `SHOW CREATE STREAM …` with the setting `show_multi_versions`: the last definitions of a stream, the newest one first. */
export function showVersions({ object }: ShowCreateQuery, { database, name, uuid }: TableId, { catalog }: QueryContext): Block {
	const history = object === "database" ? undefined : catalog.histories.find(uuid ?? "");
	if (!history) {
		const what =
			object === "database" ? `database ${database}` : `or view or dictionary ${backQuoteIfNeeded(database)}.${backQuoteIfNeeded(name)}`;
		throw new DbError("RESOURCE_NOT_FOUND", `Failed to read all versions of stream ${what}, ${notFound}`);
	}
	const rows = history.versions.toReversed().map((version): Cell[] => {
		const definition = parseStatement(version.statement, { maxDepth: 0 });
		if (definition.kind !== "create") throw new DbError("LOGICAL_ERROR", "A definition is not a CREATE query");
		delete definition.attach;
		const statement = definitionText({ ...definition, database, table: name }, false);
		return [...versionRow(history, { ...version, statement }), uuid!];
	});
	return blockOf([...versionHeader, { name: "uuid", type: types.uuid }], rows);
}
