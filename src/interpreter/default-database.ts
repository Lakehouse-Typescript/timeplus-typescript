import type { Expression, FunctionCall, Identifier, TableExpression } from "../parser/ast.ts";
import type { AnyNode } from "../parser/children.ts";
import { mapChildren } from "../parser/index.ts";
import { findTableFunction } from "../storage/table-functions/registry.ts";
import type { QueryContext } from "./context.ts";
import { isInOperator } from "./rewrite/walk.ts";

const isDictionaryFunction = (name: string): boolean => name.startsWith("dict_get") || name === "dict_has" || name === "dict_is_in";

/** Puts the database in front of all names of tables that have none, so that a view means the same wherever it is used. */
export function addDefaultDatabase<T extends object>(root: T, database: string, context: QueryContext): T {
	const qualify = (name: Identifier): Identifier => {
		if (name.parts.length > 1 || context.session.temporaryTables.has(name.parts[0]!)) return name;
		return { ...name, parts: [database, ...name.parts] };
	};
	const visitArgument = (call: FunctionCall, argument: Expression, position: number): Expression => {
		if (isDictionaryFunction(call.name) && position === 0) {
			if (argument.kind === "identifier") return qualify(argument);
			if (argument.kind === "literal" && argument.value.type === "string" && !argument.value.value.includes(".")) {
				return { ...argument, value: { type: "string", value: `${database}.${argument.value.value}` } };
			}
			return argument;
		}
		const namesTable = (isInOperator(call.name) && position === 1) || (position === 0 && findTableFunction(call.name) !== undefined);
		if (namesTable && argument.kind === "identifier") return qualify(argument);
		return visit(argument) as Expression;
	};
	const visit = (node: AnyNode): AnyNode => {
		if (node.kind === "table_expression") {
			const { table } = node as TableExpression;
			if (table) {
				(node as TableExpression).table = qualify(table);
				return node;
			}
		} else if (node.kind === "function") {
			const call = node as FunctionCall;
			const { args } = call;
			for (let i = 0; i < args.length; i++) args[i] = visitArgument(call, args[i]!, i);
			for (const parameter of call.parameters ?? []) visit(parameter);
			if (call.window) mapChildren(call.window, visit);
			return node;
		}
		return mapChildren(node, visit);
	};
	return visit(root as unknown as AnyNode) as unknown as T;
}
