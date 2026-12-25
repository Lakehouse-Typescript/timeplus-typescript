import { DbError } from "../../common/errors.ts";
import type { RenameQuery } from "../../parser/ast.ts";
import { backQuote } from "../../parser/index.ts";
import type { QueryContext } from "../context.ts";
import { registerStatement } from "../execute.ts";
import { checkDependents, databaseOf, nameOf, nothing } from "./common.ts";

type Element = RenameQuery["elements"][number];

async function renameTable({ from, to, ifExists }: Element, isDictionary: boolean, context: QueryContext): Promise<void> {
	const { catalog, currentDatabase } = context;
	const id = { database: from.database ?? currentDatabase, name: from.table };
	const table = ifExists ? catalog.find(id) : undefined;
	if (ifExists && !table) return;
	const target = { database: id.database, name: to.table };
	const inTheWay = catalog.find(target);
	if (inTheWay) throw new DbError("STREAM_ALREADY_EXISTS", `${inTheWay.engine} ${nameOf(target)} already exists.`);
	const found = catalog.find(id);
	if (!found) {
		catalog.getDatabase(id.database);
		// Proton is content with the name that a missing stream has.
		if (to.table === from.table) return;
		throw new DbError("UNKNOWN_STREAM", `Stream ${backQuote(id.database)}.${backQuote(id.name)} doesn't exist`);
	}
	if (isDictionary && found.engine !== "Dictionary") {
		throw new DbError("INCORRECT_QUERY", "Use RENAME/EXCHANGE STREAM (instead of RENAME/EXCHANGE DICTIONARY) for tables");
	}
	if (found.engine === "StorageAlert") throw new DbError("NOT_IMPLEMENTED", "Alerts cannot be renamed");
	checkDependents(found, context, { verb: "rename" });
	if (found.engine === "Stream" && catalog.getDatabase(id.database).engine === "Ordinary") {
		throw new DbError("NOT_IMPLEMENTED", "Streams of an Ordinary database cannot be renamed, since their logs are found by their names");
	}
	const needs = catalog.dependencies.needs(found.id);
	catalog.dependencies.remove(found.id);
	await databaseOf(catalog.getDatabase(id.database), "RENAME").rename(found, to.table, context.session.user);
	catalog.dependencies.set(found.id, needs);
}

function renameDatabase({ from, to, ifExists }: Element, { catalog, engine }: QueryContext): void {
	const [name, newName] = [from.database!, to.database!];
	if (ifExists && !catalog.database(name)) return;
	catalog.getDatabase(name);
	if (catalog.database(newName)) throw new DbError("DATABASE_ALREADY_EXISTS", `Database ${newName} already exists.`);
	if (engine.alerts.all.some(({ database }) => database === name)) {
		throw new DbError("NOT_IMPLEMENTED", `Database ${name} has alerts, which cannot be renamed`);
	}
	catalog.renameDatabase(name, newName);
}

registerStatement("rename", async ({ object, elements, exchange }, context) => {
	const { currentDatabase } = context;
	if (object === "database") {
		for (const element of elements) renameDatabase(element, context);
		return nothing;
	}
	for (const { from, to } of elements) {
		if ((from.database ?? currentDatabase) === (to.database ?? currentDatabase)) continue;
		throw new DbError("NOT_IMPLEMENTED", "Rename stream between different databases is not supported");
	}
	if (exchange) throw new DbError("NOT_IMPLEMENTED", "RENAME EXCHANGE is not supported");
	for (const element of elements) await renameTable(element, object === "dictionary", context);
	return nothing;
});
