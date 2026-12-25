import { DbError } from "../../common/errors.ts";
import { findHints, hintsSuffix } from "../../common/hints.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { FunctionCall } from "../../parser/ast.ts";
import type { ColumnsDescription } from "../columns.ts";
import type { Table } from "../table.ts";

/** What is known about the place where a table function stands. */
export interface TableFunctionPlace {
	/** Rows are written to its table. */
	readonly isTarget?: boolean;
	/**
	 * The columns that the statement around it asks for, for functions that would have to find them out from data. `readsSomeColumns` says
	 * that the function can read columns without knowing the others.
	 */
	columns?(readsSomeColumns: boolean): ColumnsDescription | undefined | Promise<ColumnsDescription | undefined>;
}

/** Stands in `FROM` and makes a table out of its arguments. */
export interface TableFunction {
	readonly name: string;
	readonly aliases?: readonly string[];
	/** May be written in any case. */
	readonly anyCase?: boolean;
	/** Can be used with `readonly = 1`. */
	readonly allowReadonly?: boolean;
	readonly description?: string;
	/** Unknown functions in its arguments are not taken for a wrong call of a view. */
	readonly readsArgumentsLate?: boolean;
	execute(call: FunctionCall, context: QueryContext, place: TableFunctionPlace): Table | Promise<Table>;
}

const byName = new Map<string, TableFunction>();
const byLowerName = new Map<string, TableFunction>();

export function registerTableFunctions(...list: TableFunction[]): void {
	for (const definition of list) {
		for (const name of [definition.name, ...(definition.aliases ?? [])]) {
			byName.set(name, definition);
			if (definition.anyCase) byLowerName.set(name.toLowerCase(), definition);
		}
	}
}

export function findTableFunction(name: string): TableFunction | undefined {
	return byName.get(name) ?? byLowerName.get(name.toLowerCase());
}

export function tableFunctionNames(): string[] {
	return [...byName.keys()];
}

export function getTableFunction(name: string): TableFunction {
	const found = findTableFunction(name);
	if (found) return found;
	throw new DbError("UNKNOWN_FUNCTION", `Unknown function ${name}${hintsSuffix(findHints(name, tableFunctionNames()))}`);
}
