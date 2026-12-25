import { type Column, ColumnArray, ColumnConst, type ColumnTuple } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { ArrayType, type DataType, isArray, isTuple, type TupleType } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { Argument } from "../function.ts";
import { sameOffsets } from "./support.ts";

/** `tuple.1` and `tuple.name`, also for each tuple in an array. */

/** The type inside of arrays, and how many arrays there are around it. */
function insideOfArrays(type: DataType): { type: DataType; depth: number } {
	let depth = 0;
	let inner = type;
	while (isArray(inner)) {
		inner = inner.nested;
		depth++;
	}
	return { type: inner, depth };
}

const indexTypes = new Set(["uint8", "uint16", "uint32", "uint64", "bool", "date", "datetime"]);

/** The position that a constant number or name stands for; `undefined` if the tuple has no such name and there is a default. */
function positionOf(tuple: TupleType, index: Column | undefined, type: DataType, hasDefault: boolean): number | undefined {
	if (index && indexTypes.has(type.id)) {
		const position = Number(index.get(0));
		if (position === 0) throw new DbError("ILLEGAL_INDEX", "Indices in tuples are 1-based.");
		if (position > tuple.elements.length) throw new DbError("ILLEGAL_INDEX", "Index for tuple element is out of range.");
		return position - 1;
	}
	if (!index || type.id !== "string") {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Second argument to tuple_element must be a constant uint or string");
	}
	const name = index.get(0) as string;
	const position = tuple.names.indexOf(name);
	if (position >= 0) return position;
	if (hasDefault) return undefined;
	throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Tuple doesn't have element with name '${name}'`);
}

/** The default takes the place of the arrays, so it has to have as many elements. */
function checkSizes(list: Argument, fallback: Argument, depth: number): void {
	let a = list.column.full();
	let b = fallback.column.full();
	for (let i = 0; i < depth; i++) {
		const left = (a as ColumnArray).compact();
		const right = (b as ColumnArray).compact();
		if (!sameOffsets(left.offsets, right.offsets)) {
			throw new DbError(
				"SIZES_OF_ARRAYS_DOESNT_MATCH",
				"The argument 1 and argument 3 of function tuple_element have different array sizes",
			);
		}
		a = left.data;
		b = right.data;
	}
}

function pick(column: Column, depth: number, position: number): Column {
	if (column instanceof ColumnConst) return new ColumnConst(pick(column.data, depth, position), column.size);
	if (depth === 0) return (column as ColumnTuple).elements[position]!;
	const { offsets, data } = column as ColumnArray;
	return new ColumnArray(offsets, pick(data, depth - 1, position));
}

register({
	name: "tuple_element",
	ownNulls: true,
	constantArguments: [1],
	cheap: true,
	returnType(args) {
		if (args.length !== 2 && args.length !== 3) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Number of arguments for function tuple_element doesn't match: passed ${args.length}, should be 2 or 3`,
			);
		}
		const [list, index, fallback] = args;
		const { type: tuple, depth } = insideOfArrays(list!.type);
		if (!isTuple(tuple)) {
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				`First argument for function tuple_element must be tuple or array of tuple. Actual ${list!.type.name}`,
			);
		}
		const position = positionOf(tuple, index!.constant, index!.type, fallback !== undefined);
		if (position === undefined) {
			const { depth: fallbackDepth } = insideOfArrays(fallback!.type);
			if (depth === fallbackDepth) return fallback!.type;
			throw new DbError(
				"NUMBER_OF_DIMENSIONS_MISMATCHED",
				"Dimension of types mismatched between first argument and third argument. " +
					`Dimension of 1st argument: ${depth}. Dimension of 3rd argument: ${fallbackDepth}.`,
			);
		}
		let type = tuple.elements[position]!;
		for (let i = 0; i < depth; i++) type = new ArrayType(type);
		return type;
	},
	execute([list, index, fallback]) {
		const { type: tuple, depth } = insideOfArrays(list!.type);
		const position = positionOf(tuple as TupleType, index!.column, index!.type, fallback !== undefined);
		if (position !== undefined) return pick(list!.column, depth, position);
		checkSizes(list!, fallback!, depth);
		return fallback!.column;
	},
});
