import {
	type AggregateFunction,
	type AggregateFunctionType,
	createGroups,
	type GroupedStates,
	getAggregateFunction,
} from "../../aggregates/index.ts";
import { floatReader } from "../../aggregates/numbers.ts";
import { RegressionFunction } from "../../aggregates/regression.ts";
import { type AggregateStateValue, type Column, ColumnArray, type ColumnTuple, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { aggregateParameters } from "../../interpreter/aggregate-calls.ts";
import { parseExpressions } from "../../parser/index.ts";
import { ArrayType, type DataType, isArray, isInteger, isTuple, types } from "../../types/index.ts";
import { isAggregateState } from "../core/aggregate-states.ts";
import { register } from "../core/define.ts";
import type { Argument, ArgumentInfo, FunctionContext, FunctionDefinition } from "../function.ts";
import { isNativeNumber } from "../text/texts.ts";
import { arraysOf, integerReader, sameOffsets } from "./support.ts";

/** Functions that run aggregate functions over arrays or make, finish and add up their states. */

function wrongType(message: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
}

/** The aggregate function that a text like `quantile(0.9)` names. */
function aggregateOf(name: string, text: string, types: readonly DataType[], context: FunctionContext): AggregateFunction {
	if (text === "") {
		throw new DbError("BAD_ARGUMENTS", `First argument for function ${name} (name of aggregate function) cannot be empty.`);
	}
	if (!text.endsWith(")")) return getAggregateFunction(text, types, [], context.settings);
	const start = text.indexOf("(");
	if (start <= 0 || start + 2 >= text.length) {
		throw new DbError("BAD_ARGUMENTS", `${text} doesn't look like aggregate function name in function ${name}.`);
	}
	const expressions = parseExpressions(text.slice(start + 1, -1), {
		description: `parameters of aggregate function in function ${name}`,
	});
	return getAggregateFunction(text.slice(0, start), types, aggregateParameters(expressions, context), context.settings);
}

/** Checks the number of arguments, and that the first one is the name of an aggregate function. */
function checkName(name: string, args: readonly ArgumentInfo[], least: number): string {
	if (args.length < least) {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			`Number of arguments for function ${name} doesn't match: passed ${args.length}, should be at least ${least}.`,
		);
	}
	const [{ type, constant }] = args as [ArgumentInfo];
	if (!constant || type.id !== "string") {
		wrongType(`First argument for function ${name} must be constant string: name of aggregate function.`);
	}
	return constant.get(0) as string;
}

/** Runs {@link aggregateOf} again with the arguments that `execute` gets. */
const prepared = (name: string, args: readonly Argument[], types: readonly DataType[], context: FunctionContext): AggregateFunction =>
	aggregateOf(name, args[0]!.column.get(0) as string, types, context);

/** The types of the elements of the arrays from the argument `start` on. */
function elementTypes(name: string, args: readonly ArgumentInfo[], start: number): DataType[] {
	return args
		.slice(start)
		.map(({ type }, i) =>
			isArray(type) ? type.nested : wrongType(`Argument ${start + i} for function ${name} must be an array but it has type ${type.name}.`),
		);
}

/** The elements of several arrays that have to be equally long. */
function elementsOf(name: string, args: readonly Argument[]): { offsets: Uint32Array; columns: Column[] } {
	const arrays = args.map(({ column }) => arraysOf(column));
	const { offsets } = arrays[0]!;
	if (!arrays.every((array) => sameOffsets(array.offsets, offsets))) {
		throw new DbError("SIZES_OF_ARRAYS_DOESNT_MATCH", `Lengths of all arrays passed to ${name} must be equal.`);
	}
	return { offsets, columns: arrays.map(({ data }) => data) };
}

const upTo = (count: number): Uint32Array => Uint32Array.from({ length: count }, (_, i) => i);

const arrayReduce: FunctionDefinition = {
	name: "array_reduce",
	constantArguments: [0],
	returnType(args, context) {
		const text = checkName("array_reduce", args, 2);
		return aggregateOf("array_reduce", text, elementTypes("array_reduce", args, 1), context).resultType;
	},
	execute(args, _type, rows, context) {
		const states = createGroups(prepared("array_reduce", args, elementTypes("array_reduce", args, 1), context));
		states.ensure(rows);
		const { offsets, columns } = elementsOf("array_reduce", args.slice(1));
		const groups = new Uint32Array(offsets[rows]!);
		for (let row = 0; row < rows; row++) groups.fill(row, offsets[row]!, offsets[row + 1]!);
		states.add(groups, columns, 0, groups.length);
		return states.results(upTo(rows));
	},
};

/** Elements that are aggregated ahead at the lowest level of {@link BlockStates}. */
const blockSize = 64;

/**
 * States of blocks of one array, and of pairs of blocks, pairs of these and so on, so that long ranges need few steps. The order in which
 * states are merged is that of Proton, since sums of floats depend on it.
 */
class BlockStates {
	readonly #states: GroupedStates;
	readonly #columns: readonly Column[];
	readonly #start: number;
	readonly #groups: Uint32Array;
	/** Where the states of each level begin. */
	readonly #levels: number[] = [0];

	/** `groups` is memory for as many numbers as there are elements. */
	constructor(aggregate: AggregateFunction, columns: readonly Column[], groups: Uint32Array, start: number, end: number) {
		this.#states = createGroups(aggregate);
		this.#columns = columns;
		this.#start = start;
		const count = Math.floor((end - start) / blockSize);
		this.#states.ensure(Math.max(2 * count, 1));
		this.#groups = groups;
		for (let i = 0; i < count; i++) this.#groups.fill(i, start + i * blockSize, start + (i + 1) * blockSize);
		this.#states.add(this.#groups, columns, start, start + count * blockSize);
		let from = 0;
		for (let inLevel = count; inLevel > 1; inLevel >>= 1) {
			const next = from + inLevel;
			this.#levels.push(next);
			for (let i = 0; i < 2 * (inLevel >> 1); i++) this.#states.merge(next + (i >> 1), this.#states.get(from + i));
			from = next;
		}
	}

	/** Takes elements `[start, end)` of the array into a group. */
	addRange(target: GroupedStates, group: number, start: number, end: number): void {
		const first = Math.ceil(start / blockSize);
		const last = Math.floor(end / blockSize);
		// Taking rows one by one gives other sums of floats than taking them at once, which Proton does not do here.
		const add = (from: number, to: number): void => {
			this.#groups.fill(group, this.#start + from, this.#start + to);
			target.add(this.#groups, this.#columns, this.#start + from, this.#start + to);
		};
		if (first >= last) {
			if (start < end) add(start, end);
			return;
		}
		add(start, first * blockSize);
		let level = 0;
		for (let at = first; at < last; at += 1 << level) {
			while (((at >> level) & 1) === 0 && at + (2 << level) <= last) level++;
			while (at + (1 << level) > last) level--;
			target.merge(group, this.#states.get(this.#levels[level]! + (at >> level)));
		}
		add(last * blockSize, end);
	}
}

const arrayReduceInRanges: FunctionDefinition = {
	name: "array_reduce_in_ranges",
	constantArguments: [0],
	returnType(args, context) {
		const name = "array_reduce_in_ranges";
		const text = checkName(name, args, 3);
		const { type } = args[1]!;
		if (!isArray(type)) return wrongType(`Second argument for function ${name} must be an array of ranges.`);
		if (!isTuple(type.nested) || type.nested.elements.length !== 2) {
			return wrongType(`Each array element in the second argument for function ${name} must be a tuple (index, length).`);
		}
		const [index, length] = type.nested.elements as [DataType, DataType];
		const isNative = (element: DataType): boolean => element.id === "bool" || (isInteger(element) && element.bits <= 64);
		if (!isNative(index)) wrongType(`First tuple member in the second argument for function ${name} must be ints or uints.`);
		if (!isNative(length) || (isInteger(length) && length.signed)) {
			wrongType(`Second tuple member in the second argument for function ${name} must be uints.`);
		}
		return new ArrayType(aggregateOf(name, text, elementTypes(name, args, 2), context).resultType);
	},
	execute(args, _type, rows, context) {
		const name = "array_reduce_in_ranges";
		const aggregate = prepared(name, args, elementTypes(name, args, 2), context);
		const ranges = arraysOf(args[1]!.column);
		const [indexes, lengths] = (ranges.data as ColumnTuple).elements.map((column) => integerReader(column)) as [
			(row: number) => number,
			(row: number) => number,
		];
		const { offsets, columns } = elementsOf(name, args.slice(2));
		const results = createGroups(aggregate);
		results.ensure(ranges.data.size);
		const groups = new Uint32Array(offsets[rows]!);
		for (let row = 0; row < rows; row++) {
			const size = offsets[row + 1]! - offsets[row]!;
			const blocks = new BlockStates(aggregate, columns, groups, offsets[row]!, offsets[row + 1]!);
			for (let i = ranges.offsets[row]!; i < ranges.offsets[row + 1]!; i++) {
				const index = indexes(i);
				if (index === 0) continue;
				const start = index > 0 ? index - 1 : size + index;
				const length = lengths(i);
				// Lengths of 2^63 and more come as negative numbers. Those that go beyond 2^64 give nothing.
				const end = length < 0 && start + length < 0 ? size : Math.min(start + length, size);
				if (start >= 0 && start < end) blocks.addRange(results, i, start, end);
			}
		}
		return new ColumnArray(ranges.offsets, results.results(upTo(ranges.data.size)));
	},
};

const initializeAggregation: FunctionDefinition = {
	name: "initialize_aggregation",
	ownNulls: true,
	constantArguments: [0],
	returnType(args, context) {
		const text = checkName("initialize_aggregation", args, 2);
		const types = args.slice(1).map(({ type }) => type);
		return aggregateOf("initialize_aggregation", text, types, context).resultType;
	},
	execute(args, _type, rows, context) {
		const values = args.slice(1);
		const types = values.map(({ type }) => type);
		const states = createGroups(prepared("initialize_aggregation", args, types, context));
		states.ensure(rows);
		const groups = upTo(rows);
		const columns = values.map(({ column }) => column.full());
		states.add(groups, columns, 0, rows);
		return states.results(groups);
	},
};

const stateAt = (column: Column, row: number): unknown => (column.get(row) as AggregateStateValue).state;

const finalizeAggregation: FunctionDefinition = {
	name: "finalize_aggregation",
	arity: 1,
	returnType([states]) {
		const { type } = states!;
		if (isAggregateState(type)) return type.function.resultType;
		return wrongType(
			`Argument for function 'finalize_aggregation' must have type AggregateFunction - state of aggregate function. Got '${type.name}' instead`,
		);
	},
	execute([states], resultType, rows) {
		const aggregate = (states!.type as AggregateFunctionType).function;
		const result = resultType.builder(rows);
		for (let row = 0; row < rows; row++) aggregate.result(stateAt(states!.column, row), result);
		return result.finish();
	},
};

const evalMlMethod: FunctionDefinition = {
	name: "eval_ml_method",
	returnType(args) {
		if (args.length === 0) throw new DbError("BAD_ARGUMENTS", "Function eval_ml_method requires at least one argument");
		const { type } = args[0]!;
		if (!isAggregateState(type)) {
			return wrongType("Argument for function eval_ml_method must have type AggregateFunction - state of aggregate function.");
		}
		if (type.function instanceof RegressionFunction) return types.float64;
		throw new DbError("NOT_IMPLEMENTED", `Prediction is not supported for ${type.function.name}`);
	},
	execute([models, ...features], _type, rows) {
		const model = (models!.type as AggregateFunctionType).function as RegressionFunction;
		const count = model.argumentTypes.length;
		if (features.length !== count - 1) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Predict got incorrect number of arguments. Got: ${features.length + 1}. Required: ${count}`,
			);
		}
		if (!features.every(({ type }) => isNativeNumber(type))) {
			throw new DbError("BAD_ARGUMENTS", "Prediction arguments must have numeric type");
		}
		const readers = features.map(({ type, column }) => floatReader(type, column.full()));
		const values = Float64Array.from({ length: rows }, (_, row) => {
			return model.predict(stateAt(models!.column, row) as Parameters<RegressionFunction["predict"]>[0], readers, row);
		});
		return new ColumnVector("f64", values);
	},
};

const runningAccumulate: FunctionDefinition = {
	name: "running_accumulate",
	stateful: true,
	deterministic: false,
	deterministicInQuery: false,
	ownConstants: true,
	returnType(args) {
		if (args.length < 1 || args.length > 2) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				"Incorrect number of arguments of function running_accumulate. Must be 1 or 2.",
			);
		}
		const { type } = args[0]!;
		if (isAggregateState(type)) return type.function.resultType;
		return wrongType("Argument for function running_accumulate must have type AggregateFunction - state of aggregate function.");
	},
	execute([states, groups], resultType, rows) {
		const { column, type } = states!;
		if (column.isConst) {
			throw new DbError("ILLEGAL_COLUMN", "Illegal column const(aggregate_function) of first argument of function running_accumulate");
		}
		const aggregate = (type as AggregateFunctionType).function;
		const result = resultType.builder(rows);
		let sum: unknown;
		for (let row = 0; row < rows; row++) {
			if (row === 0 || (groups && groups.column.compare(row, groups.column, row - 1, 1) !== 0)) sum = aggregate.create();
			aggregate.merge(sum, stateAt(column, row));
			aggregate.result(sum, result);
		}
		return result.finish();
	},
};

register(arrayReduce, arrayReduceInRanges, initializeAggregation, finalizeAggregation, evalMlMethod, runningAccumulate);
