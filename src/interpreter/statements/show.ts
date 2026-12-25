import { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { CreateQuery, ShowCreateQuery, ShowQuery, Statement } from "../../parser/ast.ts";
import { backQuote, cloneNode, formatNode, parseStatement, quoteString } from "../../parser/index.ts";
import { type DataType, types } from "../../types/index.ts";
import type { QueryContext } from "../context.ts";
import { executeStatement, type QueryResult, registerStatement } from "../execute.ts";
import { rowsOf } from "./common.ts";

const views: ReadonlySet<CreateQuery["object"]> = new Set(["view", "materialized_view", "scheduled_materialized_view"]);

const oneRow = (...cells: [name: string, type: DataType, value: string | number][]) =>
	rowsOf(new Block(cells.map(([name, type, value]) => ({ name, type, column: type.columnOf([value]) }), 1)));

// SHOW CREATE

function definitionOf({ object, database, table, temporary }: ShowCreateQuery, context: QueryContext): CreateQuery {
	const { catalog, currentDatabase, session } = context;
	if (object === "database") {
		if (temporary) throw new DbError("SYNTAX_ERROR", "Temporary databases are not possible.");
		return catalog.getDatabase(database ?? currentDatabase).definition;
	}
	const isTemporary = temporary || (database === undefined && session.temporaryTables.has(table!));
	const name = isTemporary ? "" : (database ?? currentDatabase);
	const found = isTemporary ? session.temporaryTables.get(table!) : catalog.getDatabase(name).table(table!);
	if (!found) {
		if (isTemporary) throw new DbError("UNKNOWN_STREAM", `Temporary stream ${backQuote(table!)} doesn't exist`);
		throw new DbError("CANNOT_GET_CREATE_STREAM_QUERY", `Stream ${backQuote(table!)} doesn't exist`);
	}
	const { definition } = found;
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

/** Text of a definition as `SHOW CREATE` and `system.tables` have it. */
export function definitionText(definition: CreateQuery, showUuid: boolean): string {
	const shown = cloneNode(definition);
	if (!showUuid) {
		delete shown.uuid;
		delete shown.toInnerUuid;
	}
	if (shown.input) delete shown.storage?.engine;
	return formatNode(shown, { multiline: true });
}

registerStatement("show_create", async (query, context) => {
	const { settings } = context;
	const definition = definitionOf(query, context);
	const text = definitionText(definition, settings.bool("show_uuid"));
	if (settings.bool("verbose") && query.object === "stream") {
		return oneRow(["statement", types.string, text], ["placements", types.string, ""]);
	}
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

/** The query on system tables that a `SHOW` statement stands for. */
function rewrite(query: ShowQuery, context: QueryContext): string {
	const { what, limit } = query;
	const ending = limit ? ` LIMIT ${formatNode(limit)}` : "";
	const where = (...conditions: string[]): string => {
		const given = conditions.filter((condition) => condition);
		return given.length > 0 ? ` WHERE ${given.join(" AND ")}` : "";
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
		case "streams":
		case "views":
		case "inputs":
		case "dictionaries":
			return tablesQuery(query, context) + ending;
		case "processlist":
			return "SELECT * FROM system.processes ORDER BY elapsed DESC";
		case "functions":
			return `SELECT * FROM system.functions${where(likeText(query, "name", false))}`;
		default:
			throw new DbError("NOT_IMPLEMENTED", `SHOW ${what.toUpperCase().replaceAll("_", " ")} is not supported`);
	}
}

/** Runs a query on behalf of another statement. */
export async function runInstead(sql: string, context: QueryContext): Promise<Omit<QueryResult, "statement" | "format">> {
	const statement: Statement = parseStatement(sql, { maxDepth: 0 });
	const { header, rows } = await executeStatement(statement, context.child());
	return { header, ...(rows && { rows }) };
}

registerStatement("show", async (query, context) => {
	if (query.what === "filesystem_caches") return rowsOf(Block.empty([{ name: "Caches", type: types.string }]));
	return runInstead(rewrite(query, context), context);
});
