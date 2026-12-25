import { type Column, ColumnConst } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { findHints, hintsSuffix } from "../../common/hints.ts";
import type { DataType } from "../../types/index.ts";
import {
	type Argument,
	executeFunction,
	type FunctionContext,
	type FunctionDefinition,
	findFunction,
	functionNames,
	registerFunctions,
	resolveReturnType,
} from "../function.ts";

/** Adds functions whose names may be written in any case, as is the rule in Proton. */
export function register(...definitions: readonly FunctionDefinition[]): void {
	registerFunctions(...definitions.map((definition) => (definition.anyCase === undefined ? { ...definition, anyCase: true } : definition)));
}

/** A function that has to be there, because the engine itself needs it. */
export function getFunction(name: string): FunctionDefinition {
	const definition = findFunction(name);
	if (!definition) throw new DbError("UNKNOWN_FUNCTION", `Unknown function ${name}${hintsSuffix(findHints(name, functionNames()))}`);
	return definition;
}

/** Works out the type and runs the function. Constant columns count as constants. */
export function callFunction(
	definition: FunctionDefinition | string,
	args: readonly Argument[],
	rows: number,
	context: FunctionContext,
): Argument {
	const resolved = typeof definition === "string" ? getFunction(definition) : definition;
	const infos = args.map(({ name, type, column }) => ({
		name,
		type,
		constant: column.isConst ? (column as Column).slice(0, 1) : undefined,
	}));
	const type: DataType = resolveReturnType(resolved, infos, context);
	return { name: "", type, column: executeFunction(resolved, args, type, rows, context) };
}

/** The column with the values: for a constant, the one with its single row. */
export function dataOf(column: Column): Column {
	return column instanceof ColumnConst ? column.data : column;
}

/** The argument at a position as {@link callFunction} and other functions take it. */
export function argument(type: DataType, column: Column, name = ""): Argument {
	return { name, type, column };
}
