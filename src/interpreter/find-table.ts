import { DbError } from "../common/errors.ts";
import type { Expression, FunctionCall, Identifier, LiteralValue, SelectQuery } from "../parser/ast.ts";
import { formatNode } from "../parser/index.ts";
import type { Table, TableId } from "../storage/table.ts";
import { findTableFunction, getTableFunction, type TableFunctionPlace } from "../storage/table-functions/registry.ts";
import { evaluateLiteral } from "./constant.ts";
import type { QueryContext } from "./context.ts";
import { columnsOfInsert } from "./insert-hints.ts";

/** Which table a name means. Temporary tables come first if there is no database. */
export function resolveTableId({ parts }: Identifier, context: QueryContext): TableId {
	if (parts.length > 2) throw new DbError("SYNTAX_ERROR", `Invalid stream name: ${parts.join(".")}`);
	const [name, database] = [parts.at(-1)!, parts.at(-2)];
	return { database: database ?? (context.session.temporaryTables.has(name) ? "" : context.currentDatabase), name };
}

/** Finds a table, whose data stay from now on until the query is over. */
export function findTable(id: TableId, context: QueryContext): Table | undefined {
	const table = id.database === "" ? context.session.temporaryTables.get(id.name) : context.catalog.find(id);
	if (table) context.use(table);
	return table;
}

/** The same, but throws if there is none. */
export function getTable(id: TableId, context: QueryContext): Table {
	const table = (id.database === "" ? context.session.temporaryTables.get(id.name) : undefined) ?? context.catalog.get(id);
	context.use(table);
	return table;
}

/** Values of `{name:type}` that a view is called with, such as `v(limit = 5)`. */
function parameterValues(call: FunctionCall, context: QueryContext): Map<string, string> {
	const values = new Map<string, string>();
	const textOf = (value: LiteralValue): string => (value.type === "string" ? value.value : formatNode({ kind: "literal", value }));
	const visit = (node: Expression): void => {
		if (node.kind !== "function") return;
		const [name, value] = node.args;
		if (node.name === "equals" && node.args.length === 2 && name?.kind === "identifier") {
			const [cast] = value!.kind === "function" && ["cast", "_cast"].includes(value!.name) ? value!.args : [];
			if (value!.kind === "literal") values.set(name.parts.join("."), textOf(value!.value));
			else if (cast?.kind === "literal") values.set(name.parts.join("."), textOf(cast.value));
			else if (value!.kind === "function" && !cast) {
				values.set(name.parts.join("."), textOf(evaluateLiteral(value!, context)));
			}
		}
		for (const argument of node.args) visit(argument);
	};
	visit(call);
	return values;
}

export interface TableFunctionUse extends TableFunctionPlace {
	/** The query that reads from the function. */
	readonly select?: SelectQuery | undefined;
}

/** Runs a table function, once for all places of a query that call it in the same way. */
export async function runTableFunction(
	call: FunctionCall,
	context: QueryContext,
	{ select, ...place }: TableFunctionUse = {},
): Promise<Table> {
	const key = formatNode(call);
	const known = place.isTarget ? undefined : context.tableFunctions.get(key);
	if (known) return known;
	const definition = getTableFunction(call.name);
	const checkRights = context.engine.access?.tableFunctionCheck(call.name, definition.allowReadonly ?? false, context);
	if (checkRights?.comesFirst) checkRights.run();
	const hints = select && { columns: (readsSomeColumns: boolean) => columnsOfInsert(select, context, readsSomeColumns) };
	const table = await definition.execute(call, context, { ...hints, ...place });
	if (checkRights?.comesFirst === false) checkRights.run();
	if (!place.isTarget) context.tableFunctions.set(key, table);
	return table;
}

/** What a call in `FROM` stands for: a view with parameters or a table function. */
export async function tableOfCall(call: FunctionCall, context: QueryContext, use?: TableFunctionUse): Promise<Table> {
	const parts = call.compoundName ? call.name.split(".") : [];
	const [database, name] = parts.length === 2 ? parts : [context.currentDatabase, call.name];
	const table = context.catalog.find({ database: database!, name: name! });
	if (table?.withParameters) return table.withParameters(parameterValues(call, context), context);
	if (table?.called && !findTableFunction(call.name)) return table.called(call.args, context);
	try {
		return await runTableFunction(call, context, use);
	} catch (error) {
		const mayBeView = !findTableFunction(call.name)?.readsArgumentsLate;
		if (mayBeView && error instanceof DbError && error.codeName === "UNKNOWN_FUNCTION") {
			error.addMessage(" or incorrect parameterized view");
		}
		throw error;
	}
}
