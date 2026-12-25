import { type Column, ColumnConst, ColumnNullable, type ColumnVector } from "../../columns/index.ts";
import type { DataType } from "../../types/index.ts";
import { type Argument, ColumnFunction } from "../function.ts";

/** Arguments that are computed only for the rows that need them. */

export function isLazy(column: Column): column is ColumnFunction {
	return column instanceof ColumnFunction && column.parameterCount === 0;
}

/** The argument, computed for all rows if it was put off. */
export function computed(arg: Argument): Argument {
	return isLazy(arg.column) ? { ...arg, column: arg.column.call([]).column } : arg;
}

/** The argument for the rows whose mask is set; the others get the default value. */
export function computedWhere(arg: Argument, mask: Uint8Array, count: number): Argument {
	if (!isLazy(arg.column)) return arg;
	const rows = mask.length;
	if (count === rows) return computed(arg);
	if (count === 0) return { ...arg, column: arg.type.defaults(rows) };
	const { column } = arg.column.filter(mask, count).call([]);
	if (column instanceof ColumnConst) return { ...arg, column: new ColumnConst(column.data, rows) };
	const places = new Int32Array(rows);
	let next = 0;
	for (let row = 0; row < rows; row++) places[row] = mask[row] === 0 ? -1 : next++;
	return { ...arg, column: column.gather(places) };
}

function notZero(data: ArrayLike<number>, out: Uint8Array): void {
	for (let row = 0; row < out.length; row++) out[row] = data[row] === 0 ? 0 : 1;
}

function wordsNotZero(words: Int32Array, out: Uint8Array): void {
	for (let row = 0; row < out.length; row++) out[row] = (words[2 * row]! | words[2 * row + 1]!) === 0 ? 0 : 1;
}

/** 1 for each number that is not zero, nan included. Nulls are not looked at. */
export function truthOf(column: Column, type: DataType): Uint8Array {
	if (column instanceof ColumnConst) return new Uint8Array(column.size).fill(truthOf(column.data, type)[0]!);
	if (column instanceof ColumnNullable) return truthOf(column.nested, type);
	const vector = column as ColumnVector;
	if (type.id === "bool") return vector.data as Uint8Array;
	const out = new Uint8Array(column.size);
	if (vector.kind === "i64" || vector.kind === "u64") wordsNotZero(vector.words, out);
	else notZero(vector.data as Uint8Array, out);
	return out;
}
