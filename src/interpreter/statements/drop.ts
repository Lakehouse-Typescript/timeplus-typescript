import { DbError } from "../../common/errors.ts";
import type { DropQuery } from "../../parser/ast.ts";
import { backQuoteIfNeeded } from "../../parser/index.ts";
import type { Table } from "../../storage/table.ts";
import type { QueryContext } from "../context.ts";
import { registerStatement } from "../execute.ts";
import {
	checkRemoval,
	checkWritable,
	databaseOf,
	dropTable,
	endTable,
	isStreaming,
	lockTable,
	nameOf,
	nothing,
	targetId,
} from "./common.ts";

const isAnyView = ({ engine }: Table): boolean =>
	engine === "View" || engine === "MaterializedView" || engine === "ScheduledMaterializedView";
const isDictionary = ({ engine }: Table): boolean => engine === "Dictionary";
const isAlert = ({ engine }: Table): boolean => engine === "StorageAlert";
const isExternalTable = ({ engine }: Table): boolean => engine === "ExternalTable";

function checkKind(table: Table, object: DropQuery["object"]): void {
	const fail = (what: string): void => {
		throw new DbError("INCORRECT_QUERY", `It ${nameOf(table.id)} is not ${what}`);
	};
	if (object === "view" && !isAnyView(table)) fail("a View");
	if (object === "dictionary" && !isDictionary(table)) fail("a Dictionary");
	if (object === "external_table" && !isExternalTable(table)) fail("a External Table");
	if (object === "input" && !table.definition?.input) fail("an Input");
}

/** A dictionary has to be called one. */
function checkDrop({ id, definition }: Table, object: DropQuery["object"], { catalog }: QueryContext): void {
	if (object === "dictionary") return;
	if (catalog.getDatabase(id.database).engine === "Dictionary") {
		throw new DbError(
			"CANNOT_DETACH_DICTIONARY_AS_STREAM",
			`Cannot drop/detach stream '${id.name}' from a database with DICTIONARY engine, use DROP DICTIONARY or DETACH DICTIONARY query instead`,
		);
	}
	if (definition?.object !== "dictionary") return;
	const name = `${id.database}.${id.name}`;
	throw new DbError(
		"CANNOT_DETACH_DICTIONARY_AS_STREAM",
		`Cannot drop/detach dictionary ${name} as stream, use DROP DICTIONARY or DETACH DICTIONARY query instead`,
	);
}

function checkRight(table: Table, context: QueryContext, rights = rightToDrop(table)): void {
	const { database, name } = table.id;
	context.engine.access?.check(context, { rights, database, table: name });
}
const rightToDrop = (table: Table): string => `DROP ${isAnyView(table) ? "VIEW" : isDictionary(table) ? "DICTIONARY" : "TABLE"}`;

async function detach(table: Table, permanently: boolean, context: QueryContext): Promise<void> {
	if (await isStreaming(table, context)) throw new DbError("NOT_IMPLEMENTED", "DETACH STREAM is not supported");
	if (isExternalTable(table)) throw new DbError("NOT_IMPLEMENTED", "Cannot DETACH external table");
	if (isDictionary(table)) throw new DbError("NOT_IMPLEMENTED", "DETACH DICTIONARY");
	checkRight(table, context);
	const { database, name } = table.id;
	const { catalog } = context;
	const changes = databaseOf(catalog.getDatabase(database), permanently ? "DETACH TABLE PERMANENTLY" : "DETACH TABLE");
	await endTable(table, changes, context);
	if (permanently || isAnyView(table)) catalog.dependencies.remove(table.id);
	await changes.detach(name, permanently);
	catalog.former.detach(table, context);
}

async function truncate(table: Table, context: QueryContext): Promise<void> {
	const fail = (message: string): void => {
		throw new DbError("SYNTAX_ERROR", message);
	};
	if (table.engine !== "Stream" && (await isStreaming(table, context))) fail("TRUNCATE STREAM is not supported");
	if (isExternalTable(table)) fail("Cannot TRUNCATE external table");
	if (isDictionary(table)) fail("Cannot TRUNCATE dictionary");
	checkRight(table, context, "TRUNCATE");
	checkWritable(table);
	checkRemoval(table, context);
	// Parts stay as long as somebody reads them. Others have nothing of the kind.
	if (!table.features.partitions) await lockTable(table, context);
	await table.truncate(context);
}

async function dropTemporary(table: Table, action: DropQuery["action"], context: QueryContext): Promise<void> {
	if (action === "detach") throw new DbError("SYNTAX_ERROR", "Unable to detach temporary table.");
	if (action === "truncate") {
		await lockTable(table, context);
		await table.truncate(context);
		return;
	}
	context.session.temporaryTables.delete(table.id.name);
	await table.shutdown(true);
	await lockTable(table, context);
	await table.whenUnread();
	await table.drop();
}

async function changeTable(query: DropQuery, context: QueryContext): Promise<void> {
	const { action, object, ifExists } = query;
	const id = targetId(query, context);
	if (id.database === "") {
		await dropTemporary(context.session.temporaryTables.get(id.name)!, action, context);
		return;
	}
	if (query.temporary) {
		if (ifExists) return;
		throw new DbError("UNKNOWN_STREAM", `Temporary stream ${backQuoteIfNeeded(id.name)} doesn't exist`);
	}
	const table = ifExists ? context.catalog.find(id) : context.catalog.get(id);
	if (!table) return;
	checkKind(table, object);
	if (action === "detach") await detach(table, query.permanently ?? false, context);
	else if (action === "truncate") await truncate(table, context);
	else {
		if (isAlert(table)) throw new DbError("INCORRECT_QUERY", `It ${nameOf(id)} is an Alert, use DROP ALERT instead`);
		checkRight(table, context);
		checkDrop(table, object, context);
		await dropTable(table, context);
	}
	if (query.noDelay && action !== "truncate") await context.catalog.former.waitFor(table, context);
}

async function changeDatabase(query: DropQuery, context: QueryContext): Promise<void> {
	const { action, database: name, ifExists, cascade, permanently, noDelay } = query;
	const { catalog } = context;
	const database = ifExists ? catalog.database(name!) : catalog.getDatabase(name!);
	if (!database) return;
	if (action === "truncate") throw new DbError("SYNTAX_ERROR", "Unable to truncate database");
	context.engine.access?.check(context, { rights: "DROP DATABASE", database: name });
	// The tables of another server stay where they are.
	const names = database.fetch ? [] : [...database.tableNames()];
	if (action === "drop" && !cascade && database.engine === "Atomic" && names.length > 0) {
		const message = "Cannot DROP non-empty database. Add CASCADE parameter to also drop all associated streams";
		throw new DbError("DATABASE_NOT_EMPTY", message);
	}
	if (action === "detach" && permanently) {
		throw new DbError("NOT_IMPLEMENTED", "DETACH PERMANENTLY is not implemented for databases");
	}
	const gone: Table[] = [];
	const wait = async (): Promise<void> => {
		for (const table of noDelay ? gone.splice(0) : []) await catalog.former.waitFor(table, context);
	};
	try {
		for (const tableName of database.changes ? names : []) {
			const table = database.table(tableName);
			// A materialized view takes its inner stream along.
			if (!table) continue;
			if (action === "detach") await detach(table, false, context);
			else {
				checkRight(table, context);
				await dropTable(table, context, true);
			}
			gone.push(table);
		}
		if (action === "detach") await wait();
		catalog.removeDatabase(name!, action === "detach", context.settings.bool("force_remove_data_recursively_on_drop"));
		await database.shutdown?.();
	} finally {
		await wait();
	}
}

registerStatement("drop", async (statement, context) => {
	const isSync = context.settings.bool("database_atomic_wait_for_drop_and_detach_synchronously");
	const query = isSync ? { ...statement, noDelay: true } : statement;
	if (query.table === undefined) await changeDatabase(query, context);
	else await changeTable(query, context);
	return nothing;
});
