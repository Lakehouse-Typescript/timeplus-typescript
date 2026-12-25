import {
	type Column,
	type ColumnArray,
	ColumnConst,
	ColumnLowCardinality,
	type ColumnNullable,
	type ColumnTuple,
	ColumnVector,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	type ArrayType,
	type DataType,
	FunctionType,
	isArray,
	isNullable,
	isTuple,
	removeLowCardinality,
	removeNullable,
} from "../../types/index.ts";
import {
	type Argument,
	type ArgumentInfo,
	type ColumnFunction,
	type FunctionContext,
	type FunctionDefinition,
	plainType,
} from "../function.ts";
import { arraysOf, isUint8, ordinal, sameOffsets } from "./support.ts";

/**
 * Functions like `array_map(x -> x + 1, list)`. The lambda runs once for the elements of all rows. With several arrays the lambda gets one
 * element of each; with one array of tuples it may take the elements of the tuple one by one.
 */
export interface MappedFunction {
	readonly name: string;
	/** There is no `f(array)` that works on the elements themselves. */
	readonly needsLambda?: boolean;
	/** The lambda has to give `uint8`; null counts as 0. */
	readonly isPredicate?: boolean;
	/** Checks the argument that stands between the lambda and the arrays, if the function has one. */
	readonly checkFixed?: (argument: ArgumentInfo) => void;
	/** `mapped` is the type that the lambda gives, or that of the elements. */
	resultType(mapped: DataType, element: DataType): DataType;
	/** `array` has offsets from zero. `mapped` has one row for each element and may be constant. */
	execute(array: ColumnArray, mapped: Column, call: MappedCall): Column;
}

export interface MappedCall {
	readonly mappedType: DataType;
	readonly resultType: DataType;
	/** The argument between the lambda and the arrays. */
	readonly fixed: Argument | undefined;
	readonly context: FunctionContext;
}

const functionType = (parameters: number): string => new FunctionType(new Array(parameters).fill(undefined)).name;

export function mappedFunction(mapped: MappedFunction): FunctionDefinition {
	const { name, needsLambda = false, isPredicate = false, checkFixed } = mapped;
	const fixed = checkFixed ? 1 : 0;
	const wrongCount = (message: string): never => {
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Function ${name} ${message}`);
	};
	const wrongType = (message: string): never => {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
	};
	return {
		name,
		lambdaParameters(known, counts) {
			if (known.length <= 1 + fixed) wrongCount(`needs at least ${fixed + 1} argument${fixed ? "s" : ""} with data`);
			const arrays = known.slice(1 + fixed);
			let tuple: readonly DataType[] = [];
			let parameters = arrays.map((type, i) => {
				if (!type || !isArray(type)) {
					const position = i + 2 + fixed;
					return wrongType(
						`Argument ${position} of function ${name} must be Array. Found ${type?.name ?? functionType(counts[position - 1]!)} instead`,
					);
				}
				if (isTuple(type.nested)) tuple = type.nested.elements;
				return plainType(type.nested);
			});
			const count = counts[0]!;
			const wrongLambda = (found: string) =>
				wrongType(
					`First argument for this overload of ${name} must be a function with ${parameters.length} arguments, found ${found} instead`,
				);
			if (known[0]) wrongLambda(known[0].name);
			if (arrays.length === 1 && tuple.length > 1 && tuple.length === count) parameters = tuple.map(plainType);
			if (count !== parameters.length) wrongLambda(functionType(count));
			return known.map((_, i) => (i === 0 ? parameters : undefined));
		},
		returnType(args) {
			const least = (needsLambda ? 2 : 1) + fixed;
			if (args.length < least) wrongCount(`needs at least ${least} argument${least > 1 ? "s" : ""}, passed ${args.length}`);
			if (args.length === 1 + fixed) {
				const { type } = args[fixed]!;
				const place = `The ${ordinal(fixed + 1)}${fixed ? "" : " and only"} argument for function ${name} must be array`;
				if (!isArray(type)) return wrongType(`${place}. Found ${type.name} instead`);
				checkFixed?.(args[0]!);
				if (isPredicate && !isUint8(type.nested)) wrongType(`${place} of UInt8. Found ${type.name} instead`);
				return mapped.resultType(type.nested, type.nested);
			}
			const [lambda] = args;
			if (!(lambda!.type instanceof FunctionType)) {
				return wrongType(`First argument for function ${name} must be a function. Actual ${lambda!.type.name}`);
			}
			if (fixed) checkFixed!(args[1]!);
			const result = removeLowCardinality(lambda!.type.returnType!);
			const plain = removeNullable(result);
			if (isPredicate && !isUint8(plain) && plain.id !== "nothing") {
				wrongType(`Expression for function ${name} must return uint8 or nullable(uint8), found ${result.name}`);
			}
			const array = args[1 + fixed]!.type;
			if (!isArray(array)) return wrongType(`Unsupported type ${array.name}`);
			return mapped.resultType(result, array.nested);
		},
		execute(args, resultType, _rows, context) {
			if (args.length === 1 + fixed) {
				const array = arraysOf(args[fixed]!.column);
				const mappedType = (args[fixed]!.type as ArrayType).nested;
				return mapped.execute(array, array.data, { mappedType, resultType, fixed: args[0], context });
			}
			const lambda = args[0]!.column as ColumnFunction;
			const type = args[0]!.type as FunctionType;
			const arrays = args.slice(1 + fixed);
			const first = arraysOf(arrays[0]!.column);
			let elements = arrays.map((argument, i): Argument => {
				const array = i === 0 ? first : arraysOf(argument.column);
				if (!sameOffsets(array.offsets, first.offsets)) {
					throw new DbError("SIZES_OF_ARRAYS_DOESNT_MATCH", `Arrays passed to ${name} must have equal size`);
				}
				return { name: "", type: (argument.type as ArrayType).nested, column: array.data };
			});
			const [only] = elements;
			if (elements.length === 1 && isTuple(only!.type) && only!.type.elements.length > 1) {
				const types = only!.type.elements;
				if (types.length === type.argumentTypes.length) {
					elements = (only!.column as ColumnTuple).elements.map((column, i) => ({ name: "", type: types[i]!, column }));
				}
			}
			const mappedType = removeLowCardinality(type.returnType!);
			let result = runLambda(lambda, first.offsets, elements);
			if (isPredicate) result = flagsOf(result, mappedType);
			return mapped.execute(first, result, { mappedType, resultType, fixed: args[1], context });
		},
	};
}

/** The values of a lambda for the elements of arrays. */
export function runLambda(lambda: ColumnFunction, offsets: Uint32Array, parameters: readonly Argument[]): Column {
	const { column } = lambda.replicate(offsets).call(parameters);
	if (column instanceof ColumnLowCardinality) return column.decode();
	if (column instanceof ColumnConst && column.data instanceof ColumnLowCardinality)
		return new ColumnConst(column.data.decode(), column.size);
	return column;
}

/** The result of a condition with 0 in place of null. */
function flagsOf(column: Column, type: DataType): Column {
	if (removeNullable(type).id === "nothing") return new ColumnConst(new ColumnVector("u8", new Uint8Array(1)), column.size);
	if (!isNullable(type)) return column;
	if (column instanceof ColumnConst) return new ColumnConst(flagsOf(column.data, type), column.size);
	const { nested, nulls } = column as ColumnNullable;
	const values = (nested as ColumnVector).data as Uint8Array;
	const flags = new Uint8Array(values.length);
	for (let i = 0; i < flags.length; i++) flags[i] = nulls[i] !== 0 ? 0 : values[i]!;
	return new ColumnVector("u8", flags);
}
