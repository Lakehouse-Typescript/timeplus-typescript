import "../../src/functions/core/index.ts";
import "../../src/functions/dates/index.ts";
import { ColumnConst, type Value } from "../../src/columns/index.ts";
import { Settings } from "../../src/common/settings.ts";
import { type Argument, executeFunction, type FunctionContext, findFunction, resolveReturnType } from "../../src/functions/function.ts";
import { parseType } from "../../src/types/index.ts";

export type Given = readonly [type: string, value: Value | readonly Value[]];

/** Calls a function. A list of values is a column, a single value a constant. Gives the type of the result and its values. */
export function call(name: string, given: readonly Given[], settings: Record<string, string> = {}): { type: string; values: Value[] } {
	const context: FunctionContext = {
		settings: new Settings(Object.entries(settings)),
		queryStart: 1_600_000_000_123_456_789n,
		timeZone: "UTC",
		currentDatabase: "default",
		currentUser: "proton",
		queryId: "query",
		storage: new Map(),
	};
	const definition = findFunction(name);
	if (!definition) throw new Error(`There is no function ${name}`);
	const rows = Math.max(1, ...given.map(([, value]) => (Array.isArray(value) ? value.length : 1)));
	const args = given.map(([typeName, value], i): Argument => {
		const type = parseType(typeName);
		const isColumn = Array.isArray(value);
		const column = type.columnOf(isColumn ? value : [value as Value]);
		return { type, name: `c${i + 1}`, column: isColumn ? column : new ColumnConst(column, rows) };
	});
	const infos = args.map(({ type, name, column }) => ({ type, name, constant: column.isConst ? (column as ColumnConst).data : undefined }));
	const type = resolveReturnType(definition, infos, context);
	const result = executeFunction(definition, args, type, rows, context);
	return { type: type.name, values: Array.from({ length: rows }, (_, row) => result.get(row)) };
}
