import {
	type Column,
	ColumnArray,
	ColumnConst,
	ColumnLowCardinality,
	ColumnMap,
	ColumnNullable,
	ColumnTuple,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { castColumn } from "../../interpreter/cast.ts";
import {
	ArrayType,
	DateTimeType,
	type DataType,
	isArray,
	isInteger,
	isLowCardinality,
	isMap,
	isFloat,
	LowCardinalityType,
	MapType,
	removeNullable,
	TupleType,
	types,
} from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { Argument, ArgumentInfo, FunctionContext, FunctionDefinition } from "../function.ts";
import { arraysOf, commonType, integerReader, interleave, sameOffsets } from "./support.ts";

/** Functions that make arrays, tuples and maps out of values, among them those behind `[1, 2]`, `(1, 2)` and `{'a': 1}`. */

function buildArrays(args: readonly Argument[], element: DataType, rows: number, context: FunctionContext): ColumnArray {
	const offsets = new Uint32Array(rows + 1);
	for (let row = 1; row <= rows; row++) offsets[row] = row * args.length;
	const columns = args.map(({ column, type }) => castColumn(column, type, element, context));
	return new ColumnArray(offsets, interleave(columns, rows));
}

const arrayCast: FunctionDefinition = {
	name: "array_cast",
	ownNulls: true,
	ownLowCardinality: true,
	cheap: true,
	returnType: (args, context) =>
		new ArrayType(
			commonType(
				args.map(({ type }) => type),
				context,
			),
		),
	execute(args, resultType, rows, context) {
		if (args.length === 0) return new ColumnConst(resultType.defaults(1), rows);
		return buildArrays(args, (resultType as ArrayType).nested, rows, context);
	},
};

const tupleCast: FunctionDefinition = {
	name: "tuple_cast",
	ownNulls: true,
	ownLowCardinality: true,
	injective: true,
	cheap: true,
	returnType(args) {
		if (args.length === 0) {
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Function tuple_cast requires at least one argument.");
		}
		return new TupleType(args.map(({ type }) => type));
	},
	execute: (args, _resultType, rows) =>
		new ColumnTuple(
			args.map(({ column }) => column),
			rows,
		),
};

/** The type of what `map_from_arrays` makes of two arrays, or of maps, which are arrays of pairs. */
function mapOfArrays(name: string, args: readonly ArgumentInfo[]): DataType {
	if (args.length !== 2) {
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Function ${name} requires 2 arguments, but ${args.length} given`);
	}
	const [keys, values] = args.map(({ type }) => {
		if (isMap(type)) return new TupleType([type.key, type.value]);
		if (isArray(type)) return type.nested;
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Arguments of function ${name} must be Array or Map, but ${type.name} is given`);
	}) as [DataType, DataType];
	return new MapType(isLowCardinality(keys) ? new LowCardinalityType(removeNullable(keys.nested)) : removeNullable(keys), values);
}

/** Keys that may be of a nullable type, but may not be null. */
function withoutNulls(keys: Column): Column {
	if (keys instanceof ColumnLowCardinality && keys.dictionary instanceof ColumnNullable) {
		const { indexes, dictionary } = keys;
		if (!indexes.some((index) => dictionary.isNullAt(index))) return new ColumnLowCardinality(dictionary.nested, indexes);
	} else if (keys instanceof ColumnNullable) {
		if (!keys.nulls.includes(1)) return keys.nested;
	} else return keys;
	throw new DbError("BAD_ARGUMENTS", "The nested column of first argument in function map_from_arrays must not contain NULLs");
}

function joinArrays(args: readonly Argument[]): ColumnMap {
	const [keys, values] = args.map(({ column }) => {
		const plain = column.full();
		return (plain instanceof ColumnMap ? plain.nested : (plain as ColumnArray)).compact();
	}) as [ColumnArray, ColumnArray];
	const keyData = withoutNulls(keys.data);
	if (!sameOffsets(keys.offsets, values.offsets)) {
		throw new DbError("SIZES_OF_ARRAYS_DONT_MATCH", "Two arguments of function map_from_arrays must have equal sizes");
	}
	return ColumnMap.from(keys.offsets, keyData, values.data);
}

const isCollection = (type: DataType | undefined): boolean => type !== undefined && (isArray(type) || isMap(type));

const mapCast: FunctionDefinition = {
	name: "map_cast",
	ownNulls: true,
	ownLowCardinality: true,
	injective: true,
	returnType(args, context) {
		if (args.length % 2 !== 0) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Function map_cast requires even number of arguments, but ${args.length} given`,
			);
		}
		if (isCollection(args[0]?.type)) return mapOfArrays("map_cast", args);
		const typeOf = (position: 0 | 1) =>
			commonType(
				args.filter((_, i) => i % 2 === position).map(({ type }) => type),
				context,
			);
		return new MapType(typeOf(0), typeOf(1));
	},
	execute(args, resultType, rows, context) {
		if (args.length === 0) return new ColumnConst(resultType.defaults(1), rows);
		if (isCollection(args[0]!.type)) return joinArrays(args);
		const { key, value } = resultType as MapType;
		const { offsets, data } = buildArrays(
			args.filter((_, i) => i % 2 === 0),
			key,
			rows,
			context,
		);
		const values = buildArrays(
			args.filter((_, i) => i % 2 === 1),
			value,
			rows,
			context,
		);
		return ColumnMap.from(offsets, data, values.data);
	},
};

const mapFromArrays: FunctionDefinition = {
	name: "map_from_arrays",
	arity: 2,
	ownLowCardinality: true,
	cheap: true,
	returnType: (args) => mapOfArrays("map_from_arrays", args),
	execute: (args) => joinArrays(args),
};

const emptyArray = (type: DataType): FunctionDefinition => ({
	name: `empty_array_${type.id}`,
	arity: 0,
	returnType: () => new ArrayType(type),
	execute: (_args, _resultType, rows) => new ColumnArray(new Uint32Array(rows + 1), type.createColumn()),
});

const emptyArrayTypes = [
	types.uint8,
	types.uint16,
	types.uint32,
	types.uint64,
	types.int8,
	types.int16,
	types.int32,
	types.int64,
	types.float32,
	types.float64,
	types.date,
	new DateTimeType(),
	types.string,
];

const emptyArrayToSingle: FunctionDefinition = {
	name: "empty_array_to_single",
	arity: 1,
	ownLowCardinality: true,
	cheap: true,
	returnType([array]) {
		if (isArray(array!.type)) return array!.type;
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Argument for function empty_array_to_single must be array.");
	},
	execute(args) {
		const { offsets, data, size } = arraysOf(args[0]!.column);
		const ends = new Uint32Array(size + 1);
		for (let row = 0; row < size; row++) ends[row + 1] = ends[row]! + Math.max(offsets[row + 1]! - offsets[row]!, 1);
		const taken = new Int32Array(ends[size]!);
		for (let row = 0; row < size; row++) {
			let from = offsets[row]!;
			if (from === offsets[row + 1]!) taken[ends[row]!] = -1;
			else for (let i = ends[row]!; i < ends[row + 1]!; i++) taken[i] = from++;
		}
		return new ColumnArray(ends, data.gather(taken));
	},
};

/** More elements than this in one column are not made. */
const mostElements = 1_000_000_000;

const arrayWithConstant: FunctionDefinition = {
	name: "array_with_constant",
	arity: 2,
	ownNulls: true,
	returnType([length, value]) {
		const { type } = length!;
		if (!((isInteger(type) && type.bits <= 64) || isFloat(type) || type.id === "bool")) {
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				`Illegal type ${type.name} of argument of function array_with_constant, expected Integer`,
			);
		}
		return new ArrayType(value!.type);
	},
	execute([length, value], _resultType, rows) {
		const offsets = new Uint32Array(rows + 1);
		const sizeAt = integerReader(length!.column);
		for (let row = 0; row < rows; row++) {
			const size = sizeAt(row);
			if (size < 0) {
				throw new DbError("TOO_LARGE_ARRAY_SIZE", "the array size cannot be negative: while executing function array_with_constant");
			}
			const end = offsets[row]! + size;
			if (end > mostElements)
				throw new DbError("TOO_LARGE_ARRAY_SIZE", "Too large array size while executing function array_with_constant");
			offsets[row + 1] = end;
		}
		return new ColumnArray(offsets, value!.column.replicate(offsets));
	},
};

register(arrayCast, tupleCast, mapCast, mapFromArrays, ...emptyArrayTypes.map(emptyArray), emptyArrayToSingle, arrayWithConstant);
