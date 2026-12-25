import { type Column, ColumnConst, type ColumnVariant } from "../../columns/index.ts";
import { type DataType, parseType } from "../../types/index.ts";
import {
	type Argument,
	executeFunction,
	type FunctionContext,
	type FunctionDefinition,
	resolveReturnType,
	setDynamicRunner,
} from "../function.ts";
import { castColumn } from "./cast.ts";
import { selectRows } from "./select.ts";

/** Functions of dynamic arguments: they run once for each type that is in the column. The result is never a constant. */

function runOnce(definition: FunctionDefinition, args: readonly Argument[], to: DataType, rows: number, context: FunctionContext): Column {
	const infos = args.map(({ name, type, column }) => ({ name, type, constant: column.isConst ? column.slice(0, 1) : undefined }));
	const type = resolveReturnType(definition, infos, context);
	const result = executeFunction(definition, args, type, rows, context);
	return type.equals(to) ? result : castColumn(result, type, to, context);
}

setDynamicRunner((definition, args, position, resultType, rows, context) => {
	const runOnType = (type: string, values: Column, others: readonly Argument[], count: number) => {
		const all = others.map((arg, i) => (i === position ? { name: arg.name, type: parseType(type), column: values } : arg));
		return runOnce(definition, all, resultType, count, context);
	};
	const { types, variants, discriminators, offsets } = args[position]!.column.full() as ColumnVariant;
	const sources: Column[] = [new ColumnConst(resultType.defaults(1), rows)];
	const choice = new Uint16Array(rows);
	for (const [place, type] of types.entries()) {
		const own = new Int32Array(rows).fill(-1);
		const wanted: number[] = [];
		for (let row = 0; row < rows; row++) {
			if (discriminators[row] !== place) continue;
			own[row] = wanted.length;
			wanted.push(row);
		}
		if (wanted.length === 0) continue;
		const isAll = wanted.length === rows;
		const values = variants[place]!.gather(Int32Array.from(wanted, (row) => offsets[row]!));
		const others = isAll ? args : args.map((arg) => ({ ...arg, column: arg.column.gather(Int32Array.from(wanted)) }));
		const result = runOnType(type, values, others, wanted.length);
		if (isAll) return result.full();
		for (const row of wanted) choice[row] = sources.length;
		sources.push(result.full().gather(own));
	}
	return selectRows(choice, sources, rows).full();
});
