import { type Column, type ColumnArray, concatColumns } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type ArrayType, type DataType, FunctionType, isArray } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { type Argument, type ColumnFunction, type FunctionDefinition, plainColumn, plainType } from "../function.ts";
import { arraysOf, sameOffsets } from "./support.ts";

const tooFew = (): never => {
	throw new DbError(
		"TOO_FEW_ARGUMENTS_FOR_FUNCTION",
		"Function array_fold requires as arguments a lambda function, at least one array and an accumulator",
	);
};

function wrongType(message: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
}

/**
 * `array_fold((sum, x) -> sum + x, list, start)`. The lambda runs first with the first elements of all arrays, then with the second ones,
 * and so on, each time only for the rows that still have elements.
 */
const arrayFold: FunctionDefinition = {
	name: "array_fold",
	ownNulls: true,
	ownLowCardinality: true,
	lambdaParameters(known, counts) {
		if (known.length < 3) tooFew();
		const types: DataType[] = [known.at(-1)!];
		for (let i = 1; i < known.length - 1; i++) {
			const type = known[i];
			if (!type || !isArray(type)) {
				const found = type?.name ?? new FunctionType(new Array(counts[i]!).fill(undefined)).name;
				return wrongType(`Argument ${i + 1} of function array_fold must be of type Array, found ${found} instead`);
			}
			types.push(plainType(type.nested));
		}
		if (known[0] || counts[0] !== types.length) {
			const found = known[0]?.name ?? new FunctionType(new Array(counts[0]!).fill(undefined)).name;
			wrongType(`First argument of function array_fold must be a lambda function with ${types.length} arguments, found ${found} instead.`);
		}
		return known.map((_, i) => (i === 0 ? types : undefined));
	},
	returnType(args) {
		if (args.length < 3) tooFew();
		const lambda = args[0]!.type;
		if (!(lambda instanceof FunctionType)) return wrongType("First argument for function array_fold must be a function");
		const { type } = args.at(-1)!;
		const given = lambda.returnType!;
		if (type.equals(given)) return type;
		throw new DbError(
			"TYPE_MISMATCH",
			`Return type of lambda function must be the same as the accumulator type, inferred return type of lambda: ${given.name}, inferred type of accumulator: ${type.name}`,
		);
	},
	execute(args, resultType, rows) {
		const start = args.at(-1)!.column.full();
		if (rows === 0) return start;
		const lists = args.slice(1, -1).map((argument): Argument => {
			const column = arraysOf(plainColumn(argument.column, argument.type));
			return { name: "", type: plainType((argument.type as ArrayType).nested), column };
		});
		const { offsets } = lists[0]!.column as ColumnArray;
		if (!lists.every(({ column }) => sameOffsets((column as ColumnArray).offsets, offsets))) {
			throw new DbError("SIZES_OF_ARRAYS_DOESNT_MATCH", "arrays_data_with_type_and_name passed to array_fold must have equal size");
		}
		return fold(args[0]!.column as ColumnFunction, lists, offsets, { name: "", type: resultType, column: start }, rows);
	},
};

function fold(lambda: ColumnFunction, lists: readonly Argument[], offsets: Uint32Array, start: Argument, rows: number): Column {
	let accumulated = start.column;
	/** The rows whose values {@link accumulated} has. */
	let active = Uint32Array.from({ length: rows }, (_, row) => row);
	const finished: Column[] = [];
	/** Where the result of each row lies in {@link finished}. */
	const places = new Uint32Array(rows);
	let count = 0;
	for (let step = 0; active.length > 0; step++) {
		const more: number[] = [];
		const done: number[] = [];
		for (let i = 0; i < active.length; i++) {
			const row = active[i]!;
			if (offsets[row + 1]! - offsets[row]! > step) more.push(i);
			else {
				places[row] = count++;
				done.push(i);
			}
		}
		if (done.length > 0) {
			finished.push(accumulated.gather(Uint32Array.from(done)));
			if (more.length === 0) break;
			accumulated = accumulated.gather(Uint32Array.from(more));
			active = Uint32Array.from(more, (i) => active[i]!);
		}
		const elements = active.map((row) => offsets[row]! + step);
		const parameters = lists.map((list) => ({ ...list, column: (list.column as ColumnArray).data.gather(elements) }));
		const body = active.length === rows ? lambda : lambda.gather(active);
		accumulated = body.call([{ ...start, column: accumulated }, ...parameters]).column.full();
	}
	return finished.length === 1 && places.every((place, row) => place === row) ? finished[0]! : concatColumns(finished).gather(places);
}

register(arrayFold);
