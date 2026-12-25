import { type Column, ColumnArray, ColumnConst, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { partialSort, unstableSort } from "../../processors/sort/unstable.ts";
import { ArrayType, isInteger } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { type MappedFunction, mappedFunction } from "./mapped.ts";
import { isUint8 } from "./support.ts";

/** `array_sort` and its relatives: the elements in the order of what the lambda gives for them, or of themselves. */

type Less = (a: number, b: number) => boolean;

function lessOf(column: Column, isReverse: boolean): Less {
	if (column instanceof ColumnVector && column.kind !== "f32" && column.kind !== "f64") {
		const data = column.data as ArrayLike<number>;
		return isReverse ? (a, b) => data[a]! > data[b]! : (a, b) => data[a]! < data[b]!;
	}
	return isReverse ? (a, b) => column.compare(a, column, b, -1) > 0 : (a, b) => column.compare(a, column, b, 1) < 0;
}

function sortArrays(array: ColumnArray, mapped: Column, isReverse: boolean, limit: number): Column {
	const { offsets, data, size } = array;
	const order = new Uint32Array(data.size);
	for (let i = 0; i < order.length; i++) order[i] = i;
	const less: Less = mapped instanceof ColumnConst ? () => false : lessOf(mapped, isReverse);
	for (let row = 0; row < size; row++) {
		const start = offsets[row]!;
		const end = offsets[row + 1]!;
		if (limit > 0) partialSort(order, start, Math.min(start + limit, end), end, less);
		else unstableSort(order, start, end, less);
	}
	return new ColumnArray(offsets, data.gather(order));
}

function sortFunction(name: string, isReverse: boolean, isPartial: boolean): MappedFunction {
	return {
		name,
		resultType: (_mapped, element) => new ArrayType(element),
		...(isPartial && {
			checkFixed({ type }) {
				if (isInteger(type) || isUint8(type)) return;
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					`Illegal type ${type.name} of limit argument of function ${name} (must be UInt or Int)`,
				);
			},
		}),
		execute(array, mapped, { fixed }) {
			// Proton takes the limit of the first row for all of them. Negative ones are no limit at all.
			const limit = isPartial && array.size > 0 ? Number(fixed!.column.get(0)) : 0;
			return sortArrays(array, mapped, isReverse, limit < 0 ? array.data.size : limit);
		},
	};
}

register(
	...[
		sortFunction("array_sort", false, false),
		sortFunction("array_reverse_sort", true, false),
		sortFunction("array_partial_sort", false, true),
		sortFunction("array_partial_reverse_sort", true, true),
	].map(mappedFunction),
);
