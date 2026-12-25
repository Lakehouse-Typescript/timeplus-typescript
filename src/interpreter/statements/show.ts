import { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { CreateQuery, ShowCreateQuery, ShowQuery } from "../../parser/ast.ts";
import { backQuote, formatNode, quoteString } from "../../parser/index.ts";
import type { Database } from "../../storage/catalog.ts";
import { definitionText } from "../../storage/definition-text.ts";
import { definitionOfSystemTable } from "../../storage/system/system-table.ts";
import { type DataType, types } from "../../types/index.ts";
import type { QueryContext } from "../context.ts";
import { registerStatement } from "../execute.ts";
import { noDefinition, rowsOf, runInstead } from "./common.ts";
import { showAccess } from "./show-access.ts";
import { showObjects, showVersions } from "./show-objects.ts";

const views: ReadonlySet<CreateQuery["object"]> = new Set(["view", "materialized_view", "scheduled_materialized_view"]);

const oneRow = (...cells: [name: string, type: DataType, value: string | number][]) =>
	rowsOf(new Block(cells.map(([name, type, value]) => ({ name, type, column: type.columnOf([value]) }), 1)));

// SHOW CREATE

/** The definition of a database. Those that are only in memory do not know the settings that they were made with. */
function definitionOfDatabase({ definition }: Database): CreateQuery {
	const engine = definition.storage?.engine;
	if (engine?.name !== "Memory" && engine?.name !== "Dictionary") return definition;
	return { ...definition, storage: { kind: "storage", engine: { ...engine, noBrackets: engine.name === "Dictionary" } } };
}

function definitionOf({ object, database, table, temporary }: ShowCreateQuery, context: QueryContext): CreateQuery {
	const { catalog, currentDatabase, session } = context;
	if (object === "database") {
		if (temporary) throw new DbError("SYNTAX_ERROR", "Temporary databases are not possible.");
		return definitionOfDatabase(catalog.getDatabase(database ?? currentDatabase));
	}
	const isTemporary = temporary || (database === undefined && session.temporaryTables.has(table!));
	const home = isTemporary ? undefined : catalog.getDatabase(database ?? currentDatabase);
	const found = home ? home.table(table!) : session.temporaryTables.get(table!);
	const saved = found ? found.definition : home?.changes?.savedDefinition(table!);
	if (!found && !saved) {
		throw home ? noDefinition(home, table!) : new DbError("UNKNOWN_STREAM", `Temporary stream ${backQuote(table!)} doesn't exist`);
	}
	const definition = saved ?? (found?.id.database === "system" ? definitionOfSystemTable(found) : undefined);
	if (!definition && home?.fetch) {
		throw new DbError("CANNOT_GET_CREATE_STREAM_QUERY", `There is no SHOW CREATE STREAM query for Database${home.engine}`);
	}
	if (!definition) {
		throw new DbError("THERE_IS_NO_QUERY", `Unable to show the create query of ${table}. Maybe it was created by the system.`);
	}
	const place = `${backQuote(definition.database ?? "")}.${backQuote(definition.table ?? "")}`;
	if (object === "view" && !views.has(definition.object)) throw new DbError("BAD_ARGUMENTS", `${place} is not a VIEW`);
	if (object === "dictionary" && definition.object !== "dictionary") {
		throw new DbError("BAD_ARGUMENTS", `${place} is not a DICTIONARY`);
	}
	return definition;
}

registerStatement("show_create", async (query, context) => {
	const { settings } = context;
	const definition = definitionOf(query, context);
	if (settings.bool("show_multi_versions")) {
		const { database = context.currentDatabase, table: name = "", uuid } = definition;
		return rowsOf(showVersions(query, { database, name, uuid }, context));
	}
	const text = definitionText({ ...definition, attach: false }, settings.bool("show_uuid"), { hidePasswords: true });
	return oneRow(["statement", types.string, text]);
});

// EXISTS

function exists({ object, temporary, database, table }: ShowCreateQuery, { catalog, currentDatabase, session }: QueryContext): boolean {
	if (object === "database") return catalog.database(database ?? currentDatabase) !== undefined;
	if (temporary) {
		if (object === "dictionary") throw new DbError("SYNTAX_ERROR", "Temporary dictionaries are not possible.");
		return session.temporaryTables.has(table!);
	}
	const found = catalog.find({ database: database ?? currentDatabase, name: table! });
	if (!found) return false;
	if (object === "view") return found.engine === "View" || found.engine === "MaterializedView";
	return object !== "dictionary" || found.engine === "Dictionary";
}

registerStatement("exists", async (query, context) => oneRow(["result", types.uint8, exists(query, context) ? 1 : 0]));

// SHOW …

/** `LIKE '…'` with all that can stand around it. */
function likeText({ like, notLike, caseInsensitiveLike }: ShowQuery, column: string, not = notLike): string {
	return like ? `${column} ${not ? "NOT " : ""}${caseInsensitiveLike ? "ILIKE" : "LIKE"} ${quoteString(like)}` : "";
}

function tablesQuery(query: ShowQuery, context: QueryContext): string {
	const { what, from, temporary, where } = query;
	if (temporary && from) throw new DbError("SYNTAX_ERROR", "The `FROM` and `TEMPORARY` cannot be used together in `SHOW TABLES`");
	const database = from || context.currentDatabase;
	context.catalog.getDatabase(database);
	const isDictionaries = what === "dictionaries";
	if (temporary && isDictionaries) throw new DbError("SYNTAX_ERROR", "Temporary dictionaries are not possible.");
	const conditions = [temporary ? "is_temporary" : `database = ${quoteString(database)}`];
	if (!context.settings.bool("include_internal_streams")) conditions.push("NOT starts_with(name, '.inner.')");
	if (what === "views") conditions.push("engine IN ('View', 'MaterializedView')");
	else if (what === "inputs") conditions.push("is_input = 1");
	else if (!isDictionaries) conditions.push("engine != 'StorageAlert'");
	const like = likeText(query, "name");
	if (like) conditions.push(like);
	else if (where) conditions.push(`(${formatNode(where)})`);
	return `SELECT name FROM system.${isDictionaries ? "dictionaries" : "tables"} WHERE ${conditions.join(" AND ")}`;
}

/** `SHOW INPUTS` with the setting `verbose`. */
function inputsQuery(query: ShowQuery, { catalog, currentDatabase }: QueryContext): string {
	const { from, where } = query;
	const database = from || currentDatabase;
	catalog.getDatabase(database);
	const conditions = [`database = ${quoteString(database)}`, likeText(query, "name"), where ? `(${formatNode(where)})` : ""];
	const columns = "database, name, type, target_streams, created, last_modified_by, created_by";
	return `SELECT ${columns} FROM system.inputs WHERE ${conditions.filter((condition) => condition).join(" AND ")}`;
}

/** The query on system tables that a `SHOW` statement stands for. */
function rewrite(query: ShowQuery, context: QueryContext): string {
	const { what, limit } = query;
	const ending = limit ? ` LIMIT ${formatNode(limit)}` : "";
	const where = (...conditions: string[]): string => {
		const given = conditions.filter((condition) => condition);
		return given.length > 0 ? ` WHERE ${given.join(" AND ")}` : "";
	};
	/** `LIKE` or `WHERE`, as Proton has it for tables that are shown as they are. */
	const chosen = (table: string, column: string): string => {
		const condition = query.where && !query.like ? `(${formatNode(query.where)})` : likeText(query, column);
		return `SELECT * FROM system.${table}${where(condition)}${ending}`;
	};
	switch (what) {
		case "databases":
			return `SELECT name FROM system.databases${where(likeText(query, "name"))}${ending}`;
		case "clusters":
			return `SELECT DISTINCT cluster FROM system.clusters${where(likeText(query, "cluster"))}${ending}`;
		case "cluster":
			return `SELECT * FROM system.clusters WHERE cluster = ${quoteString(query.cluster!)}`;
		case "settings":
			return `SELECT name, type, value FROM system.settings${where(query.changed ? "changed = 1" : "", likeText(query, "name", false))}`;
		case "inputs":
			if (context.settings.bool("verbose")) return inputsQuery(query, context) + ending;
			return tablesQuery(query, context) + ending;
		case "streams":
		case "views":
		case "dictionaries":
			return tablesQuery(query, context) + ending;
		case "processlist":
			return "SELECT * FROM system.processes ORDER BY elapsed DESC";
		case "disks":
			return chosen("disks", "name");
		case "storage_policies":
			return chosen("storage_policies", "policy_name");
		case "privileges":
			return "SELECT * FROM system.privileges";
		default:
			throw new DbError("NOT_IMPLEMENTED", `SHOW ${what.toUpperCase().replaceAll("_", " ")} is not supported`);
	}
}

registerStatement("show", async (query, context) => {
	switch (query.what) {
		case "access":
			return showAccess(context);
		case "filesystem_caches": {
			const names = context.engine.disks.caches.map(({ name }) => name);
			return rowsOf(new Block([{ name: "Caches", type: types.string, column: types.string.columnOf(names) }], names.length));
		}
		case "functions":
			return rowsOf(await showObjects("function", query, context));
		case "format_schemas":
			return rowsOf(await showObjects("format_schema", query, context));
		case "alerts":
			return rowsOf(await showObjects("alert", query, context));
		case "tasks":
			return rowsOf(await showObjects("task", query, context));
	}
	const own = context.child();
	// Another server that cannot be reached has no tables, but not here.
	own.settings.set("get_tables_ignore_error", "0");
	return runInstead(rewrite(query, own), own);
});

registerStatement("describe_cache", async ({ name }, context) => {
	const cache = context.engine.disks.caches.find((one) => one.name === name);
	if (!cache) throw new DbError("BAD_ARGUMENTS", `There is no cache by name: ${name}`);
	const { maxSize, maxElements, maxSegmentSize, keepsWritten, hitsThreshold, path } = cache.settings;
	const numbers = {
		max_size: maxSize,
		max_elements: maxElements,
		max_file_segment_size: maxSegmentSize,
		cache_on_write_operations: Number(keepsWritten),
		cache_hits_threshold: hitsThreshold,
		current_size: cache.size,
		current_elements: cache.count,
	};
	const columns = Object.entries(numbers).map(([column, value]) => {
		const type = column.startsWith("cache_") ? types.uint8 : types.uint64;
		return { name: column, type, column: type.columnOf([type === types.uint8 ? value : BigInt(value)]) };
	});
	return rowsOf(new Block([...columns, { name: "path", type: types.string, column: types.string.columnOf([path]) }], 1));
});
