import { type Column, ColumnConst, ColumnTuple, ColumnVector } from "../../columns/index.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { type DataType, isInterval, TupleType } from "../../types/index.ts";
import { argument, callFunction, dataOf, getFunction, register } from "../core/define.ts";
import { type Argument, type FunctionDefinition, resolveReturnType } from "../function.ts";
import { deltasOf } from "./deltas.ts";
import { isMoment } from "./moments.ts";

function wrongType(message: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
}

/** The columns in a tuple. They are constant if it is. */
function elementsOf(column: Column): Column[] {
	const { elements } = dataOf(column) as ColumnTuple;
	return column.isConst ? elements.map((element) => new ColumnConst(element, column.size)) : [...elements];
}

/** Adds the intervals of a tuple to a date, one after the other. */
function defineSumWithTuple(name: string, operator: "plus" | "minus"): FunctionDefinition {
	return {
		name,
		arity: 2,
		returnType(args, context) {
			const [moment, tuple] = args as [(typeof args)[0], (typeof args)[0]];
			if (!isMoment(moment.type)) {
				wrongType(`Illegal type ${moment.type.name} of first argument of function ${name}. Should be a date or a date with time`);
			}
			if (!(tuple.type instanceof TupleType)) {
				return wrongType(`Illegal type ${moment.type.name} of second argument of function ${name}. Should be a tuple`);
			}
			const constants = tuple.constant && (dataOf(tuple.constant) as ColumnTuple).elements;
			let type: DataType = moment.type;
			for (const [i, element] of tuple.type.elements.entries()) {
				try {
					const added = { name: "", type: element, constant: constants?.[i] };
					type = resolveReturnType(getFunction(operator), [{ name: "", type }, added], context);
				} catch (error) {
					throw toDbError(error).addMessage(`While executing function ${name} for tuple element ${i}`);
				}
			}
			return type;
		},
		execute(args, _type, rows, context) {
			let sum = args[0]!;
			const { elements } = args[1]!.type as TupleType;
			for (const [i, column] of elementsOf(args[1]!.column).entries()) {
				sum = callFunction(operator, [sum, argument(elements[i]!, column)], rows, context);
			}
			return sum.column;
		},
	};
}

function negated(column: Column, rows: number): Column {
	const { words } = deltasOf(column).negated();
	const values = new ColumnVector("i64", new BigInt64Array(words.buffer));
	return column.isConst ? new ColumnConst(values, rows) : values;
}

/** Puts an interval behind others, or adds it to the last one if that has the same unit. The result is a tuple. */
function defineSumOfIntervals(name: string, operator: "plus" | "minus"): FunctionDefinition {
	const isMerged = (types: readonly DataType[], added: DataType) => types.length > 0 && types.at(-1)!.name === added.name;
	return {
		name,
		arity: 2,
		returnType(args) {
			const [first, added] = [args[0]!.type, args[1]!.type];
			if (!(first instanceof TupleType || isInterval(first))) {
				wrongType(`Illegal type ${first.name} of first argument of function ${name}, must be tuple or interval`);
			}
			if (!isInterval(added)) {
				wrongType(`Illegal type ${added.name} of second argument of function ${name}, must be interval`);
			}
			const units = first instanceof TupleType ? first.elements : [first];
			for (const type of units) {
				if (isInterval(type)) continue;
				wrongType(`Illegal type ${type.name} of Tuple element of first argument of function ${name}, must be interval`);
			}
			return new TupleType(isMerged(units, added) ? units : [...units, added]);
		},
		execute(args, _type, rows, context) {
			const [first, added] = args as [Argument, Argument];
			const isTuple = first.type instanceof TupleType;
			const units = isTuple ? (first.type as TupleType).elements : [first.type];
			const columns = isTuple ? elementsOf(first.column) : [first.column];
			if (isMerged(units, added.type)) {
				const last = argument(added.type, columns.pop()!);
				columns.push(callFunction(operator, [last, added], rows, context).column);
			} else columns.push(operator === "plus" ? added.column : negated(added.column, rows));
			return new ColumnTuple(
				columns.map((column) => column.full()),
				rows,
			);
		},
	};
}

register(
	defineSumWithTuple("add_tuple_of_intervals", "plus"),
	defineSumWithTuple("subtract_tuple_of_intervals", "minus"),
	defineSumOfIntervals("add_interval", "plus"),
	defineSumOfIntervals("subtract_interval", "minus"),
);
