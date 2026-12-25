import type { CreateQuery, Expression, FunctionCall, TableExpression } from "../../parser/ast.ts";
import { type AnyNode, walk } from "../../parser/index.ts";
import type { TableId } from "../../storage/table.ts";
import type { QueryContext } from "../context.ts";
import { isParameterizedView } from "../parameters.ts";
import { isInOperator } from "../rewrite/walk.ts";

function tableIn(argument: Expression | undefined, { currentDatabase }: QueryContext): TableId | undefined {
	let parts: readonly string[] = [];
	if (argument?.kind === "identifier") parts = argument.parts;
	else if (argument?.kind === "literal" && argument.value.type === "string") parts = argument.value.value.split(".");
	if (parts.length === 0 || parts.length > 2) return undefined;
	return { database: parts.at(-2) ?? currentDatabase, name: parts.at(-1)! };
}

/** The argument of a function that names a table. */
function namedTable({ name, args }: FunctionCall): Expression | undefined {
	if (name === "join_get" || name === "dict_has" || name === "dict_is_in" || name.startsWith("dict_get")) return args[0];
	return isInOperator(name) ? args[1] : undefined;
}

/** Tables that have to be there for the table with this definition to work. */
export function dependenciesOf(query: CreateQuery, context: QueryContext): TableId[] {
	const found = new Map<string, TableId>();
	const add = (id: TableId | undefined): void => {
		if (id) found.set(JSON.stringify([id.database, id.name]), id);
	};
	const { columns, select, storage, to } = query;
	// Views with parameters are not kept in mind.
	if (isParameterizedView(query)) return [];
	if (columns) {
		walk(columns, (node) => {
			if (node.kind === "function") add(tableIn(namedTable(node as FunctionCall), context));
			return undefined;
		});
	}
	if (select && query.object !== "stream") {
		walk(select, (node: AnyNode) => {
			if (node.kind === "table_expression") add(tableIn((node as TableExpression).table, context));
			return undefined;
		});
	}
	if (storage?.engine?.name === "Dictionary") add(tableIn(storage.engine.args[0], context));
	if (to) add({ database: to.database ?? context.currentDatabase, name: to.table });
	found.delete(JSON.stringify([query.database, query.table]));
	return [...found.values()].filter((id) => context.catalog.find(id));
}
