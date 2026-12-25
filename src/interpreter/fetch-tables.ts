import type { Expression, FunctionCall, Identifier } from "../parser/ast.ts";
import type { Database } from "../storage/catalog.ts";
import type { TableId } from "../storage/table.ts";
import { findTableFunction } from "../storage/table-functions/registry.ts";
import type { QueryContext } from "./context.ts";
import { isInOperator } from "./rewrite/walk.ts";

/**
 * Tables of other servers. A query finds its tables without waiting, so a database that has to ask another server for them is asked before
 * the query is looked at. Each table is asked for once in a statement.
 */

const fetchesKey = "fetched tables";

const idOf = (parts: readonly string[], database: string): TableId => ({ database: parts.at(-2) ?? database, name: parts.at(-1)! });

/** The table that the argument of a function names. */
function tableOfCall({ name, args, compoundName }: FunctionCall, database: string): TableId | undefined {
	if (compoundName) return idOf(name.split("."), database);
	const takesText = name === "join_get" || name.startsWith("dict");
	const isFirst = takesText || findTableFunction(name) !== undefined;
	const argument: Expression | undefined = isInOperator(name) ? args[1] : isFirst ? args[0] : undefined;
	if (argument?.kind === "identifier") return idOf(argument.parts, database);
	if (takesText && argument?.kind === "literal" && argument.value.type === "string") return idOf(argument.value.value.split("."), database);
	return undefined;
}

/** All tables that a part of a statement names. Some of them may be something else, such as a column behind `IN`. */
function collect(part: object, database: string, found: TableId[]): void {
	const { kind, table, database: own } = part as { kind?: string; table?: string | Identifier; database?: string };
	if (kind === "literal") return;
	if (typeof table === "string") found.push({ database: own ?? database, name: table });
	else if (kind === "table_expression" && table) found.push(idOf(table.parts, database));
	else if (kind === "function") {
		const id = tableOfCall(part as FunctionCall, database);
		if (id) found.push(id);
	}
	for (const value of Object.values(part)) if (typeof value === "object" && value !== null) collect(value, database, found);
}

async function fetchFrom(database: Database, names: ReadonlySet<string> | undefined, context: QueryContext): Promise<void> {
	let fetches = context.storage.get(fetchesKey) as Map<string, Promise<void>> | undefined;
	if (!fetches) {
		fetches = new Map();
		context.storage.set(fetchesKey, fetches);
	}
	const keyOf = (name?: string): string => JSON.stringify([database.name, name]);
	const running = fetches.get(keyOf());
	if (running) return running;
	if (!names) {
		const fetch = database.fetch!(undefined, context);
		fetches.set(keyOf(), fetch);
		return fetch;
	}
	const missing = new Set([...names].filter((name) => !fetches.has(keyOf(name))));
	if (missing.size > 0) {
		const fetch = database.fetch!(missing, context);
		for (const name of missing) fetches.set(keyOf(name), fetch);
	}
	await Promise.all(Array.from(names, (name) => fetches.get(keyOf(name))));
}

/** Asks other servers for the tables that a statement or a query names. */
export async function fetchTables(root: object, context: QueryContext): Promise<void> {
	const { remote } = context.catalog;
	if (remote.size === 0) return;
	const found: TableId[] = [];
	collect(root, context.currentDatabase, found);
	const wanted = new Map<Database, Set<string>>();
	for (const { database, name } of found) {
		const home = remote.get(database);
		if (!home || context.session.temporaryTables.has(name)) continue;
		const names = wanted.get(home);
		if (names) names.add(name);
		else wanted.set(home, new Set([name]));
	}
	await Promise.all(Array.from(wanted, ([database, names]) => fetchFrom(database, names, context)));
}

/** Asks other servers for all tables of some databases, for lists of tables. */
export async function fetchDatabases(names: Iterable<string>, context: QueryContext): Promise<void> {
	const { remote } = context.catalog;
	await Promise.all(
		Array.from(names, (name) => {
			const database = remote.get(name);
			return database && fetchFrom(database, undefined, context);
		}),
	);
}
