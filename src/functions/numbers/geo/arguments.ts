import type { Column, ColumnVector } from "../../../columns/index.ts";
import { DbError } from "../../../common/errors.ts";
import type { DataType } from "../../../types/index.ts";
import { numberShape } from "../../core/numbers.ts";
import type { ArgumentInfo } from "../../function.ts";

export function requireArgument(
	name: string,
	args: readonly ArgumentInfo[],
	index: number,
	isWanted: (type: DataType) => boolean,
	wanted: string,
): void {
	const type = args[index]?.type;
	if (!type) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Incorrect number of arguments of function ${name}`);
	if (isWanted(type)) return;
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of ${index} argument of function ${name} expected ${wanted}`);
}

export const isFloat = (type: DataType) => numberShape(type)?.float === true;

/** Numbers of up to 64 bits, and not bool. */
export function isNativeNumber(type: DataType): boolean {
	const shape = numberShape(type);
	return shape !== undefined && shape.bytes <= 8;
}

/** A column of floats as doubles. */
export function doublesOf(column: Column): Float64Array {
	const { data } = column.full() as ColumnVector;
	return data instanceof Float64Array ? data : Float64Array.from(data as Float32Array);
}
