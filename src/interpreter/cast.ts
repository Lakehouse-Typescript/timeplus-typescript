import { type Column, ColumnConst } from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import { executeFunction, findFunction, type FunctionContext, type FunctionDefinition, resolveReturnType } from "../functions/function.ts";
import { type DataType, types } from "../types/index.ts";

/** `accurate` throws where a value does not fit, `accurate_or_null` gives null for it. */
export type CastMode = "cast" | "accurate" | "accurate_or_null";

const names: Record<CastMode, string> = { cast: "_cast", accurate: "accurate_cast", accurate_or_null: "accurate_cast_or_null" };

export function castFunction(mode: CastMode = "cast"): FunctionDefinition {
	const definition = findFunction(names[mode]);
	if (!definition) throw new DbError("LOGICAL_ERROR", `Function ${names[mode]} is not registered`);
	return definition;
}

/** Changes the type of a column. With `accurate_or_null` the result is nullable. */
export function castColumn(column: Column, from: DataType, to: DataType, context: FunctionContext, mode: CastMode = "cast"): Column {
	if (from.equals(to) && mode !== "accurate_or_null") return column;
	const definition = castFunction(mode);
	const name = types.string.columnOf([to.name]);
	const type = resolveReturnType(
		definition,
		[
			{ type: from, name: "" },
			{ type: types.string, name: "", constant: name },
		],
		context,
	);
	return executeFunction(
		definition,
		[
			{ column, type: from, name: "" },
			{ column: new ColumnConst(name, column.size), type: types.string, name: "" },
		],
		type,
		column.size,
		context,
	);
}
