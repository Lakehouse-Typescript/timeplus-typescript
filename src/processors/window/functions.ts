import { type AggregateFunction, type AggregateFunctionFamily, registerAggregateFunctions } from "../../aggregates/aggregate-function.ts";
import { decimalToNumber, floatReader } from "../../aggregates/numbers.ts";
import { numberParameter } from "../../aggregates/support.ts";
import type { Column, ColumnBuilder, Value } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { exp } from "../../common/exp.ts";
import { type DataType, isDecimal, tryLeastSupertype, types } from "../../types/index.ts";
import { hasIntegerFields, putField } from "./fields.ts";

/** What a window function sees while it computes the value of one row. Rows are numbered from the start of the input. */
export interface WindowView {
	readonly row: number;
	/** Counts the rows of the partition from 1. */
	readonly rowNumber: number;
	/** {@link rowNumber} of the first row with the same place in the order. */
	readonly rank: number;
	/** Counts the places in the order from 1. */
	readonly denseRank: number;
	readonly frameStart: number;
	/** Behind the last row of the frame. */
	readonly frameEnd: number;
	/** Finds the block that has a row. */
	blockOf(row: number): WindowBlock;
}

/** Rows that came in together. */
export interface WindowBlock {
	/** Number of the first row. */
	readonly start: number;
	/** Never constant and without low cardinality. */
	readonly columns: readonly Column[];
}

/** What functions such as `row_number` count. */
export type Count = "rowNumber" | "rank" | "denseRank";

/** Computes the values of one call. `args` are positions of columns. */
export type WindowEvaluator = (view: WindowView, args: readonly number[], output: ColumnBuilder) => void;

/** A function that works on the rows of a window and not as an aggregate function. */
export class WindowFunction implements AggregateFunction<never> {
	readonly name: string;
	readonly parameters: readonly Value[];
	readonly argumentTypes: readonly DataType[];
	readonly resultType: DataType;
	/** Makes an evaluator for one run of a query. */
	readonly open: () => WindowEvaluator;
	/** The function does nothing but count rows. */
	readonly counts: Count | undefined;

	constructor(
		name: string,
		argumentTypes: readonly DataType[],
		parameters: readonly Value[],
		resultType: DataType,
		open: () => WindowEvaluator,
		counts?: Count,
	) {
		this.name = name;
		this.argumentTypes = argumentTypes;
		this.parameters = parameters;
		this.resultType = resultType;
		this.open = open;
		this.counts = counts;
	}

	#fail(): never {
		throw new DbError("BAD_ARGUMENTS", `The function '${this.name}' can only be used as a window function, not as an aggregate function`);
	}

	create(): never {
		return undefined as never;
	}

	add(): void {
		this.#fail();
	}

	merge(): void {
		this.#fail();
	}

	result(): void {
		this.#fail();
	}

	serialize(): void {
		this.#fail();
	}

	deserialize(): never {
		return this.#fail();
	}

	clone(): never {
		return this.create();
	}
}

function bad(message: string): never {
	throw new DbError("BAD_ARGUMENTS", message);
}

type Make = (name: string, types: readonly DataType[], parameters: readonly Value[]) => WindowFunction;

/** Functions that count rows. */
function counter(counts: Count): Make {
	const evaluate: WindowEvaluator = (view, _args, output) => output.append(BigInt(view[counts]));
	return (name, argumentTypes, parameters) => new WindowFunction(name, argumentTypes, parameters, types.uint64, () => evaluate, counts);
}

function checkOffsetType(type: DataType): void {
	if (!hasIntegerFields(type)) bad(`Offset must be an integer, '${type.name}' given`);
}

/** Reads an offset. Numbers that a signed 64-bit integer cannot hold count as negative. */
function offsetAt(view: WindowView, position: number): number {
	const block = view.blockOf(view.row);
	const value = block.columns[position]!.get(view.row - block.start) as number | bigint;
	return typeof value === "bigint" ? Number(BigInt.asIntN(64, value)) : value;
}

const MOST = "9223372036854775807";

/** `lag_in_frame` and `lead_in_frame`: the value of a row before or after this one, if the frame has it. */
function neighbor(direction: 1 | -1): Make {
	return (name, argumentTypes, parameters) => {
		if (argumentTypes.length === 0) bad(`Function ${name} takes at least one argument`);
		if (parameters.length > 0) bad(`Function ${name} cannot be parameterized`);
		const [type, offsetType, defaultType] = argumentTypes as [DataType, DataType?, DataType?];
		if (offsetType) checkOffsetType(offsetType);
		if (defaultType) {
			const common = tryLeastSupertype([type, defaultType]);
			const both = `the argument type '${type.name}' and the default value type '${defaultType.name}'`;
			if (!common) bad(`There is no supertype for ${both}`);
			else if (!type.equals(common)) bad(`The supertype '${common.name}' for ${both} is not the same as the argument type`);
			if (argumentTypes.length > 3) bad(`Function '${name}' accepts at most 3 arguments, ${argumentTypes.length} given`);
		}
		const evaluate: WindowEvaluator = (view, args, output) => {
			const offset = offsetType ? offsetAt(view, args[1]!) : 1;
			if (offset < 0) bad(`The offset for function ${name} must be in (0, ${MOST}], ${offset} given`);
			const row = view.row + offset * direction;
			if (row >= view.frameStart && row < view.frameEnd) {
				const block = view.blockOf(row);
				output.appendFrom(block.columns[args[0]!]!, row - block.start);
			} else if (defaultType) {
				const block = view.blockOf(view.row);
				putField(output, block.columns[args[2]!]!.get(view.row - block.start), defaultType, type);
			} else output.appendDefault();
		};
		return new WindowFunction(name, argumentTypes, parameters, type, () => evaluate);
	};
}

const nthValue: Make = (name, argumentTypes, parameters) => {
	if (argumentTypes.length !== 2) bad(`Function ${name} takes exactly two arguments`);
	if (parameters.length > 0) bad(`Function ${name} cannot be parameterized`);
	checkOffsetType(argumentTypes[1]!);
	const evaluate: WindowEvaluator = (view, args, output) => {
		const offset = offsetAt(view, args[1]!);
		if (offset <= 0) bad(`The offset for function ${name} must be in (1, ${MOST}], ${offset} given`);
		const row = view.frameStart + offset - 1;
		if (row >= view.frameEnd) return output.appendDefault();
		const block = view.blockOf(row);
		output.appendFrom(block.columns[args[0]!]!, row - block.start);
	};
	return new WindowFunction(name, argumentTypes, parameters, argumentTypes[0]!, () => evaluate);
};

/** Reads a column as floats, looking at each column object only once. */
function floats(type: DataType): (view: WindowView, position: number) => number {
	let known: Column | undefined;
	let read: (row: number) => number = () => 0;
	return (view, position) => {
		const block = view.blockOf(view.row);
		const column = block.columns[position]!;
		if (column !== known) {
			known = column;
			const scale = isDecimal(type) || type.id === "datetime64" ? (type as DataType & { readonly scale: number }).scale : 0;
			read = scale > 0 ? (row) => decimalToNumber(column.get(row) as number | bigint, scale) : floatReader(type, column);
		}
		return read(view.row - block.start);
	};
}

/**
 * Sums, counts and so on in which rows count less the older they are. What is remembered of the rows before stays from one partition
 * to the next. `next` gives the new result, and changes the numbers in `memory`; `factor` tells how much the rows before still count.
 */
function decayed(
	hasValue: boolean,
	next: (memory: Float64Array, factor: number, value: number) => number,
	dateTime = "datetime, datetime64",
): Make {
	return (name, argumentTypes, parameters) => {
		if (parameters.length !== 1) bad(`Function ${name} takes exactly one parameter`);
		const length = numberParameter(parameters[0]!);
		const count = hasValue ? 2 : 1;
		if (argumentTypes.length !== count) bad(`Function ${name} takes exactly ${hasValue ? "two arguments" : "one argument"}`);
		const [valueType, timeType] = [argumentTypes[0]!, argumentTypes[count - 1]!];
		if (hasValue && !valueType.isNumber) bad(`Argument 0 must be a number, '${valueType.name}' given`);
		if (!timeType.isNumber && timeType.id !== "datetime" && timeType.id !== "datetime64") {
			bad(`Argument ${count - 1} must be ${dateTime} or a number, '${timeType.name}' given`);
		}
		const open = (): WindowEvaluator => {
			const [valueAt, timeAt] = [floats(valueType), floats(timeType)];
			const memory = new Float64Array(2);
			let last = 0;
			return (view, args, output) => {
				const value = hasValue ? valueAt(view, args[0]!) : 0;
				const time = timeAt(view, args[count - 1]!);
				output.append(next(memory, exp((last - time) / length), value));
				last = time;
			};
		};
		return new WindowFunction(name, argumentTypes, parameters, types.float64, open);
	};
}

function family(name: string, create: Make, anyCase = false): AggregateFunctionFamily {
	return { name, anyCase, create, defaultWhenEmpty: true, dependsOnOrder: true, windowOnly: true };
}

registerAggregateFunctions(
	family("rank", counter("rank"), true),
	family("dense_rank", counter("denseRank"), true),
	family("row_number", counter("rowNumber"), true),
	family("lag_in_frame", neighbor(-1), true),
	family("lead_in_frame", neighbor(1), true),
	family("nth_value", nthValue, true),
	family(
		"exponential_time_decayed_sum",
		decayed(true, (memory, factor, value) => {
			memory[0] = value + factor * memory[0]!;
			return memory[0];
		}),
		true,
	),
	family(
		"exponential_time_decayed_max",
		decayed(true, (memory, factor, value) => {
			const before = factor * memory[0]!;
			// biome-ignore lint/complexity/useMathMinMax: a value that is nan stays
			memory[0] = value < before ? before : value;
			return memory[0];
		}),
		true,
	),
	family(
		"exponential_time_decayed_count",
		decayed(false, (memory, factor) => {
			memory[0] = factor * memory[0]! + 1;
			return memory[0];
		}),
		true,
	),
	family(
		"exponential_time_decayed_avg",
		decayed(
			true,
			(memory, factor, value) => {
				memory[0] = factor * memory[0]! + value;
				memory[1] = factor * memory[1]! + 1;
				return memory[0] / memory[1];
			},
			"DateTime, DateTime64",
		),
		true,
	),
);
