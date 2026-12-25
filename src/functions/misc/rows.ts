import { type Column, ColumnArray, ColumnNullable, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	ArrayType,
	type DataType,
	getLeastSupertype,
	isArray,
	isInteger,
	isNullable,
	makeNullable,
	removeNullable,
	types,
} from "../../types/index.ts";
import { castColumn } from "../core/cast.ts";
import { valuesToText } from "../core/convert-text.ts";
import { register } from "../core/define.ts";
import { bigSource, chunkSize, convertIntegers } from "../core/numbers.ts";
import { selectRows } from "../core/select.ts";
import type { FunctionContext, FunctionDefinition } from "../function.ts";
import { asTheyAre } from "./columns.ts";

/** Functions that look at other rows of the same block, or at the block. */

const ofBlock = { cheap: true, foldable: false, deterministic: false, deterministicInQuery: false } as const;

function wordsColumn(rows: number, value: (row: number) => number): ColumnVector {
	const words = new Uint32Array(2 * rows);
	for (let row = 0; row < rows; row++) words[2 * row] = value(row);
	return new ColumnVector("u64", new BigUint64Array(words.buffer));
}

/** Counts the blocks that a call has seen. */
function nextBlock({ memory }: FunctionContext): number {
	const number = Number(memory?.get("blocks") ?? 0);
	memory?.set("blocks", number + 1);
	return number;
}

register(
	{
		name: "block_size",
		arity: 0,
		...ofBlock,
		returnType: () => types.uint64,
		execute: (_args, _type, rows) => wordsColumn(rows, () => rows),
	},
	{
		name: "block_number",
		arity: 0,
		...ofBlock,
		stateful: true,
		returnType: () => types.uint64,
		execute(_args, _type, rows, context) {
			const number = nextBlock(context);
			return wordsColumn(rows, () => number);
		},
	},
	{
		name: "row_number_in_block",
		arity: 0,
		...ofBlock,
		foldable: true,
		stateful: true,
		returnType: () => types.uint64,
		execute: (_args, _type, rows) => wordsColumn(rows, (row) => row),
	},
	{
		/** What `row_number` is in streaming queries: counts the rows of all blocks from 0. */
		name: "__streaming_row_number",
		arity: 0,
		...ofBlock,
		stateful: true,
		returnType: () => types.uint64,
		execute(_args, _type, rows, { memory }) {
			const first = Number(memory?.get("rows") ?? 0);
			memory?.set("rows", first + rows);
			return new ColumnVector(
				"u64",
				BigUint64Array.from({ length: rows }, (_, row) => BigInt(first + row)),
			);
		},
	},
);

const MAX_OFFSET = 1n << 30n;

/** Which rows to take from the source, and -1 where there is none. */
function neighborRows(offsets: Column, rows: number): Int32Array {
	const taken = new Int32Array(rows).fill(-1);
	const read = bigSource(convertIntegers(offsets.full(), "i64"));
	for (let start = 0; start < rows; start += chunkSize) {
		const count = Math.min(chunkSize, rows - start);
		const chunk = read(start, count);
		for (let i = 0; i < count; i++) {
			const offset = chunk[i]!;
			if (offset > MAX_OFFSET || offset < -MAX_OFFSET) {
				throw new DbError("ARGUMENT_OUT_OF_BOUND", `Too large offset: ${offset} in function neighbor`);
			}
			const row = start + i + Number(offset);
			if (row >= 0 && row < rows) taken[start + i] = row;
		}
	}
	return taken;
}

/** Puts the default of the same row where no row was taken. */
export function takeDefaults(found: Column, taken: Int32Array, defaults: Column, rows: number): Column {
	const choice = new Uint8Array(rows);
	for (let row = 0; row < rows; row++) choice[row] = taken[row]! < 0 ? 1 : 0;
	return selectRows(choice, [found, defaults], rows).full();
}

const neighbor: FunctionDefinition = {
	name: "neighbor",
	...asTheyAre,
	stateful: true,
	deterministic: false,
	deterministicInQuery: false,
	returnType(args) {
		if (args.length < 2 || args.length > 3) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Number of arguments for function neighbor doesn't match: passed ${args.length}, should be from 2 to 3`,
			);
		}
		const [value, offset, other] = args;
		if (!isInteger(offset!.type)) {
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				`Illegal type ${offset!.type.name} of second argument of function neighbor - should be an integer`,
			);
		}
		return other ? getLeastSupertype([value!.type, other.type]) : value!.type;
	},
	execute([value, offset, other], type, rows, context) {
		const source = castColumn(value!.column, value!.type, type, context);
		if (offset!.column.isConst && rows > 0 && Number(offset!.column.get(0)) === 0) return source;
		const taken = neighborRows(offset!.column, rows);
		const found = source.full().gather(taken);
		if (!other) return found;
		return takeDefaults(found, taken, castColumn(other.column, other.type, type, context), rows);
	},
};

/** The type of the difference of two values of a type; undefined if there is none. */
function differenceType(type: DataType): DataType | undefined {
	switch (type.id) {
		case "uint8":
		case "int8":
		case "bool":
			return types.int16;
		case "uint16":
		case "int16":
		case "date":
			return types.int32;
		case "float32":
		case "float64":
			return types.float64;
		case "uint32":
		case "uint64":
		case "int32":
		case "int64":
		case "date32":
		case "datetime":
			return types.int64;
		default:
			return undefined;
	}
}

/** Subtracts from each value the one before that is not null. */
function differences(
	data: ArrayLike<number> | ArrayLike<bigint>,
	out: number[] | bigint[],
	nulls: Uint8Array | undefined,
	first: boolean,
): void {
	const values = data as ArrayLike<number>;
	const target = out as number[];
	let previous: number | undefined;
	for (let row = 0; row < values.length; row++) {
		if (nulls && nulls[row] !== 0) continue;
		const value = values[row]!;
		if (previous !== undefined) target[row] = value - previous;
		else if (first) target[row] = value;
		previous = value;
	}
}

/** `first` is true if the first row gets its own value and not 0. */
function runningDifference(name: string, first: boolean): FunctionDefinition {
	return {
		name,
		arity: 1,
		ownNulls: true,
		ownConstants: true,
		stateful: true,
		deterministic: false,
		deterministicInQuery: false,
		returnType([arg]) {
			const type = differenceType(removeNullable(arg!.type));
			if (!type) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Argument for function ${name} must have numeric type.`);
			return isNullable(arg!.type) ? makeNullable(type) : type;
		},
		execute([arg], type, rows) {
			const { column } = arg!;
			if (column.isConst) return type.constant(type.defaultValue(), rows);
			const nulls = column instanceof ColumnNullable ? column.nulls : undefined;
			const { data } = (nulls ? (column as ColumnNullable).nested : column) as ColumnVector;
			const plain = removeNullable(type);
			const isWide = plain.id === "int64";
			let result: ColumnVector;
			if (isWide) {
				const out = new BigInt64Array(rows);
				if (data instanceof BigInt64Array || data instanceof BigUint64Array) {
					differences(data, out as unknown as bigint[], nulls, first);
				} else {
					const doubles = new Float64Array(rows);
					differences(data, doubles as unknown as number[], nulls, first);
					for (let row = 0; row < rows; row++) out[row] = BigInt(doubles[row]!);
				}
				result = new ColumnVector("i64", out);
			} else {
				const { kind } = plain.createColumn() as ColumnVector;
				const out = kind === "f64" ? new Float64Array(rows) : kind === "i16" ? new Int16Array(rows) : new Int32Array(rows);
				differences(data as unknown as number[], out as unknown as number[], nulls, first);
				result = new ColumnVector(kind, out);
			}
			return nulls ? new ColumnNullable(result, nulls) : result;
		},
	};
}

const runningConcurrency: FunctionDefinition = {
	name: "running_concurrency",
	arity: 2,
	ownNulls: true,
	stateful: true,
	returnType(args) {
		const [begin, end] = args;
		if (!begin!.type.equals(end!.type)) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Function running_concurrency must be called with two arguments having the same type.");
		}
		if (!["date", "datetime", "datetime64"].includes(begin!.type.id)) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Arguments for function running_concurrency must be date, datetime, or datetime64.");
		}
		return types.uint32;
	},
	execute(args, _type, rows) {
		const [begin, end] = args;
		if (begin!.column.isConst !== end!.column.isConst) {
			throw new DbError("ILLEGAL_COLUMN", "Constant columns are not supported at the moment");
		}
		const begins = (begin!.column.full() as ColumnVector).data as Uint32Array;
		const ends = (end!.column.full() as ColumnVector).data as Uint32Array;
		/** Ends that are still to come, as a heap with the smallest in front. */
		const open: number[] = [];
		const out = new Uint32Array(rows);
		for (let row = 0; row < rows; row++) {
			if (begins[row]! > ends[row]!) {
				const [from, to] = args.map(({ column, type }) => `'${valuesToText(column.slice(row, row + 1), type, 1).get(0)}'`);
				throw new DbError("INCORRECT_DATA", `Incorrect order of events: ${from} > ${to}`);
			}
			pushHeap(open, ends[row]!);
			while (open.length > 0 && open[0]! <= begins[row]!) popHeap(open);
			out[row] = open.length;
		}
		return new ColumnVector("u32", out);
	},
};

function pushHeap(heap: number[], value: number): void {
	let at = heap.push(value) - 1;
	while (at > 0) {
		const parent = (at - 1) >> 1;
		if (heap[parent]! <= value) break;
		heap[at] = heap[parent]!;
		at = parent;
	}
	heap[at] = value;
}

function popHeap(heap: number[]): void {
	const value = heap.pop()!;
	const { length } = heap;
	if (length === 0) return;
	let at = 0;
	for (;;) {
		let child = 2 * at + 1;
		if (child >= length) break;
		if (child + 1 < length && heap[child + 1]! < heap[child]!) child++;
		if (heap[child]! >= value) break;
		heap[at] = heap[child]!;
		at = child;
	}
	heap[at] = value;
}

register(
	neighbor,
	runningDifference("running_difference", false),
	runningDifference("running_difference_starting_with_first_value", true),
	runningConcurrency,
	{
		name: "lag_behind",
		arity: 0,
		returnType: () => types.uint64,
		execute(_args, type, rows) {
			if (rows > 0) throw new DbError("LOGICAL_ERROR", "Function lag_behind shall not be invoked directly");
			return type.createColumn();
		},
	},
);

register(
	{
		name: "monotonic",
		arity: 1,
		stateful: true,
		deterministic: false,
		deterministicInQuery: false,
		foldable: false,
		ownConstants: true,
		returnType([start]) {
			if (!isInteger(start!.type) && start!.type.id !== "bool") {
				const { baseName } = start!.type;
				throw new DbError("BAD_ARGUMENTS", `Function monotonic requires integer argumengt but given ${baseName}`);
			}
			if (!start!.constant) throw new DbError("BAD_ARGUMENTS", "Function monotonic requires constant argument");
			return types.int64;
		},
		/** Counts on from block to block. */
		execute([start], _type, rows, { memory }) {
			const first = (memory?.get("next") as bigint | undefined) ?? BigInt(start!.column.get(0) as number | bigint);
			memory?.set("next", first + BigInt(rows));
			return new ColumnVector(
				"i64",
				BigInt64Array.from({ length: rows }, (_, row) => first + BigInt(row)),
			);
		},
	},
	{
		name: "replicate",
		...asTheyAre,
		returnType(args) {
			if (args.length < 2) {
				throw new DbError("TOO_FEW_ARGUMENTS_FOR_FUNCTION", `Function replicate expect at least two arguments, got ${args.length}`);
			}
			const wrong = args.findIndex(({ type }, i) => i > 0 && !isArray(type));
			if (wrong > 0) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Argument ${wrong + 1} for function replicate must be array.`);
			return new ArrayType(args[0]!.type);
		},
		/** The first list says how often each value is there. */
		execute([value, list], _type, rows) {
			const { offsets } = (list!.column.full() as ColumnArray).compact();
			const sources = new Uint32Array(offsets[rows]!);
			for (let row = 0; row < rows; row++) sources.fill(row, offsets[row], offsets[row + 1]);
			return new ColumnArray(offsets, value!.column.full().gather(sources));
		},
	},
);
