import { type Column, ColumnArray, ColumnConst, ColumnString, ColumnTuple } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { ArrayType, type DataType, isArray, isTuple, TupleType, types } from "../../types/index.ts";
import { dataOf, register } from "../core/define.ts";
import type { FunctionDefinition } from "../function.ts";
import { interleave, isUint8, u8Column } from "./support.ts";

function wrongType(message: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
}

interface FlatElement {
	readonly path: readonly string[];
	readonly type: DataType;
}

/** The elements of a tuple, and those of tuples inside it and inside its arrays. */
function flattenType(type: DataType): FlatElement[] {
	if (isTuple(type)) {
		return type.elements.flatMap((element, i) =>
			flattenType(element).map((inner) => ({ ...inner, path: [type.names[i]!, ...inner.path] })),
		);
	}
	if (isArray(type)) return flattenType(type.nested).map(({ path, type }) => ({ path, type: new ArrayType(type) }));
	return [{ path: [], type }];
}

function flattenColumn(column: Column): Column[] {
	if (column instanceof ColumnTuple) return column.elements.flatMap(flattenColumn);
	if (column instanceof ColumnArray) return flattenColumn(column.data).map((data) => new ColumnArray(column.offsets, data));
	return [column];
}

const flattenTuple: FunctionDefinition = {
	name: "flatten_tuple",
	arity: 1,
	returnType([tuple]) {
		const { type } = tuple!;
		if (!isTuple(type) || !type.hasNames) {
			return wrongType(`Argument for function 'flatten_tuple' must be Named Tuple. Got '${type.name}'`);
		}
		const elements = flattenType(type);
		return new TupleType(
			elements.map((element) => element.type),
			elements.map(({ path }) => path.join(".")),
		);
	},
	execute: ([tuple], _type, rows) => new ColumnTuple(flattenColumn(tuple!.column.full()), rows),
};

const tupleToPairs: FunctionDefinition = {
	name: "tuple_to_name_value_pairs",
	arity: 1,
	returnType([tuple]) {
		const { type } = tuple!;
		if (!isTuple(type)) return wrongType("First argument for function tuple_to_name_value_pairs must be a tuple.");
		const [first] = type.elements;
		if (!first) return wrongType("The argument tuple for function tuple_to_name_value_pairs must not be empty.");
		if (!type.elements.every((element) => first.equals(element))) {
			wrongType("The argument tuple for function tuple_to_name_value_pairs must contain just one type.");
		}
		return new ArrayType(new TupleType([types.string, first]));
	},
	execute([tuple], _type, rows) {
		const { names } = tuple!.type as TupleType;
		const { elements } = tuple!.column.full() as ColumnTuple;
		const keys = interleave(
			names.map((name) => new ColumnConst(ColumnString.of([name]), rows)),
			rows,
		);
		const offsets = Uint32Array.from({ length: rows + 1 }, (_, row) => row * names.length);
		return new ColumnArray(offsets, new ColumnTuple([keys, interleave(elements, rows)]));
	},
};

/** `validate_nested_array_sizes(condition, list, …)` fails if arrays of a row have different sizes. */
const validateSizes: FunctionDefinition = {
	name: "validate_nested_array_sizes",
	returnType(args) {
		if (args.length < 3) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Function validate_nested_array_sizes needs more than two arguments; passed ${args.length}.`,
			);
		}
		for (const [i, { type }] of args.entries()) {
			if (i === 0 ? isUint8(type) : isArray(type)) continue;
			const position = i === 0 ? "first" : i;
			wrongType(
				`Illegal type ${type.name} of ${position} argument of function validate_nested_array_sizes Must be ${i === 0 ? "uint" : "array"}.`,
			);
		}
		return types.uint8;
	},
	execute([condition, ...lists], _type, rows) {
		const conditions = condition!.column.full();
		const arrays = lists.map(({ name, column }) => {
			return { name, isConst: column.isConst, offsets: (dataOf(column) as ColumnArray).offsets };
		});
		const size = ({ offsets, isConst }: (typeof arrays)[number], row: number): number =>
			isConst ? offsets[1]! - offsets[0]! : offsets[row + 1]! - offsets[row]!;
		const [first, ...others] = arrays;
		for (let row = 0; row < rows; row++) {
			if (conditions.isDefaultAt(row)) continue;
			const wanted = size(first!, row);
			for (const array of others) {
				const found = size(array, row);
				if (found === wanted) continue;
				throw new DbError(
					"SIZES_OF_ARRAYS_DOESNT_MATCH",
					`Elements '${first!.name}' and '${array.name}' of Nested data structure (array columns) ` +
						`have different array sizes (${wanted} and ${found} respectively) on row ${row}`,
				);
			}
		}
		return u8Column(new Uint8Array(rows).fill(1));
	},
};

register(flattenTuple, tupleToPairs, validateSizes);
