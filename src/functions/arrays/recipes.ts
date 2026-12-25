import { type Column, ColumnConst, ColumnTuple, ColumnVector } from "../../columns/index.ts";
import { toDbError } from "../../common/errors.ts";
import { type DataType, TupleType, types } from "../../types/index.ts";
import { callFunction, dataOf, getFunction } from "../core/define.ts";
import { type Argument, type ArgumentInfo, type FunctionContext, type FunctionDefinition, resolveReturnType } from "../function.ts";
import { numberReader } from "./support.ts";

/**
 * Many functions of tuples are only put together from other functions. A recipe says how, and is followed twice: with the types of the
 * arguments to find the type of the result, and with their columns to get the result.
 */
export type Recipe = <T extends ArgumentInfo>(tools: Tools<T>, args: readonly T[]) => T;

/** What a recipe can do with its arguments, which are types or columns. */
export interface Tools<T> {
	/** Calls another function. */
	call(name: string, ...args: readonly T[]): T;
	elements(tuple: T): readonly T[];
	tuple(elements: readonly T[]): T;
	number(type: DataType, value: number): T;
	/** Does something for each element of a tuple of a function. Errors about types tell which element it was. */
	each(name: string, elements: readonly T[], act: (element: T, position: number) => void): void;
	/** The value of an argument that is a number and constant. */
	constantNumber(argument: T): number | undefined;
}

function typeTools(context: FunctionContext): Tools<ArgumentInfo> {
	return {
		call: (name, ...args) => ({ name: "", type: resolveReturnType(getFunction(name), args, context) }),
		elements({ type, constant }) {
			const constants = constant && (dataOf(constant) as ColumnTuple).elements;
			return (type as TupleType).elements.map((element, i) => ({ name: "", type: element, constant: constants?.[i] }));
		},
		tuple: (elements) => ({ name: "", type: new TupleType(elements.map(({ type }) => type)) }),
		number: (type) => ({ name: "", type }),
		constantNumber: ({ constant }) => constant && numberReader(dataOf(constant))(0),
		each(name, elements, act) {
			for (const [i, element] of elements.entries()) {
				try {
					act(element, i);
				} catch (error) {
					throw toDbError(error).addMessage(`While executing function ${name} for tuple element ${i}`);
				}
			}
		},
	};
}

function columnTools(rows: number, context: FunctionContext): Tools<Argument> {
	const constant = (column: Column): Column => new ColumnConst(column, rows);
	return {
		call: (name, ...args) => callFunction(name, args, rows, context),
		elements({ type, column }) {
			const { elements } = dataOf(column) as ColumnTuple;
			return (type as TupleType).elements.map((element, i) => {
				return { name: "", type: element, column: column.isConst ? constant(elements[i]!) : elements[i]! };
			});
		},
		tuple(elements) {
			const columns = elements.map(({ column }) => column.full());
			return { name: "", type: new TupleType(elements.map(({ type }) => type)), column: new ColumnTuple(columns, rows) };
		},
		number(type, value) {
			const data = type === types.uint8 ? Uint8Array.of(value) : Float64Array.of(value);
			return { name: "", type, column: constant(new ColumnVector(type === types.uint8 ? "u8" : "f64", data)) };
		},
		constantNumber: ({ column }) => numberReader(dataOf(column))(0),
		each: (_name, elements, act) => elements.forEach(act),
	};
}

/** The two parts of a function that a recipe makes. */
export function followRecipe(recipe: Recipe): Pick<FunctionDefinition, "returnType" | "execute"> {
	return {
		returnType: (args, context) => recipe(typeTools(context), args).type,
		execute(args, _type, rows, context) {
			// If all arguments are constant, there is one row, and the functions inside work on usual columns as they do in Proton.
			const isConst = args.every(({ column }) => column.isConst);
			const usual = isConst ? args.map((argument) => ({ ...argument, column: argument.column.full() })) : args;
			return recipe(columnTools(rows, context), usual).column;
		},
	};
}
