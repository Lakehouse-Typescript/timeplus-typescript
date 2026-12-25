import { DbError } from "../common/errors.ts";
import type { Expression, FunctionCall, Identifier, LiteralValue, SelectQuery } from "../parser/ast.ts";
import { formatNode } from "../parser/index.ts";
import type { Table, TableId } from "../storage/table.ts";
import { getTableFunction, type TableFunctionPlace } from "../storage/table-functions/registry.ts";
import { evaluateLiteral } from "./constant.ts";
import type { QueryContext } from "./context.ts";
import { columnsOfInsert } from "./insert-hints.ts";

/** Which table a name means. Temporary tables come first if there is no database. */
export function resolveTableId({ parts }: Identifier, context: QueryContext): TableId {
	if (parts.length > 2) throw new DbError("SYNTAX_ERROR", `Invalid stream name: ${parts.join(".")}`);
	const [name, database] = [parts.at(-1)!, parts.at(-2)];
	return { database: database ?? (context.session.temporaryTables.has(name) ? "" : context.currentDatabase), name };
}

export function findTable(id: TableId, context: QueryContext): Table | undefined {
	return id.database === "" ? context.session.temporaryTables.get(id.name) : context.catalog.find(id);
}

export function getTable(id: TableId, context: QueryContext): Table {
	return (id.database === "" ? context.session.temporaryTables.get(id.name) : undefined) ?? context.catalog.get(id);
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

/** Runs a table function, once for all places of a query that call it in the same way. `select` is the query that reads from it. */
export async function runTableFunction(
	call: FunctionCall,
	context: QueryContext,
	{ select, ...place }: TableFunctionPlace & { select?: SelectQuery | undefined } = {},
): Promise<Table> {
	const key = formatNode(call);
	const known = place.isTarget ? undefined : context.tableFunctions.get(key);
	if (known) return known;
	const parts = call.name.split(".");
	const view =
		parts.length > 2 ? undefined : context.catalog.find({ database: parts.at(-2) ?? context.currentDatabase, name: parts.at(-1)! });
	if (view?.withParameters) return view.withParameters(parameterValues(call, context), context);
	let definition: ReturnType<typeof getTableFunction>;
	try {
		definition = getTableFunction(call.name);
	} catch (error) {
		if (error instanceof DbError && error.codeName === "UNKNOWN_FUNCTION") error.addMessage(" or incorrect parameterized view");
		throw error;
	}
	const checkRights = context.engine.access?.tableFunctionCheck(call.name, definition.allowReadonly ?? false, context);
	if (checkRights?.comesFirst) checkRights.run();
	const hints = select && { columns: (readsSomeColumns: boolean) => columnsOfInsert(select, context, readsSomeColumns) };
	const table = await definition.execute(call, context, { ...hints, ...place });
	if (checkRights?.comesFirst === false) checkRights.run();
	if (!place.isTarget) context.tableFunctions.set(key, table);
	return table;
}
