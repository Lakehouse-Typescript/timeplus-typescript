import { AggregateFunctionType, getAggregateFunction, makeStateType, wrapState } from "../../aggregates/index.ts";
import type { BitmapSet, Halves } from "../../aggregates/bitmap-set.ts";
import { setNumbersOf } from "../../aggregates/group-bitmap.ts";
import { type Column, ColumnAggregateState, ColumnArray, type ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { ArrayType, type DataType, isArray, isInteger, types } from "../../types/index.ts";
import { convertNumbers } from "../core/convert-numbers.ts";
import { dataOf, register } from "../core/define.ts";
import type { Argument, FunctionDefinition } from "../function.ts";
import { allocateWords, arraysOf, u8Column, u64Column } from "./support.ts";

/** Functions of the sets of integers that `group_bitmap` has as its states. */

function wrongType(message: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
}

/** The type of the numbers in a set, if `type` is one of sets. */
function numbersIn(type: DataType): DataType | undefined {
	return type instanceof AggregateFunctionType && type.function.name === "group_bitmap" ? type.function.argumentTypes[0] : undefined;
}

function needBitmap(name: string, type: DataType, position = "First", end = "."): DataType {
	return numbersIn(type) ?? wrongType(`${position} argument for function ${name} must be a bitmap but it has type ${type.name}${end}`);
}

const isUnsigned = (type: DataType): boolean => type.id === "bool" || (isInteger(type) && !type.signed && type.bits <= 64);

/** Reads the sets of a column. */
function setsOf({ column }: Argument): (row: number) => BitmapSet {
	const { states } = dataOf(column) as ColumnAggregateState;
	return column.isConst ? () => states[0]!.state as BitmapSet : (row) => states[row]!.state as BitmapSet;
}

function stateColumn(type: DataType, sets: readonly BitmapSet[]): Column {
	return new ColumnAggregateState(sets.map(wrapState), (type.createColumn() as ColumnAggregateState).create);
}

/** Integers cast to uint64, as halves. */
function halvesIn(column: Column): (row: number) => Halves {
	const { data } = convertNumbers(column, "u64", column.size) as ColumnVector;
	const words = new Uint32Array(data.buffer, data.byteOffset, data.length * 2);
	return (row) => ({ high: words[2 * row + 1]!, low: words[2 * row]! });
}

function halvesOf({ column }: Argument): (row: number) => Halves {
	const read = halvesIn(dataOf(column));
	return column.isConst ? () => read(0) : read;
}

const build: FunctionDefinition = {
	name: "bitmap_build",
	arity: 1,
	returnType([array], { settings }) {
		const { type } = array!;
		if (!isArray(type)) return wrongType(`First argument for function bitmap_build must be an array but it has type ${type.name}.`);
		if (!setNumbersOf(type.nested)) wrongType(`Unexpected type ${type.name} of argument of function bitmap_build`);
		return makeStateType(getAggregateFunction("group_bitmap", [type.nested], [], settings));
	},
	execute([array], type, rows) {
		const { offsets, data } = arraysOf(array!.column.full());
		const aggregate = (type as AggregateFunctionType).function;
		const sets = Array.from({ length: rows }, () => aggregate.create() as BitmapSet);
		for (let row = 0; row < rows; row++) {
			for (let i = offsets[row]!; i < offsets[row + 1]!; i++) aggregate.add(sets[row], [data], i);
		}
		return stateColumn(type, sets);
	},
};

const toArray: FunctionDefinition = {
	name: "bitmap_to_array",
	arity: 1,
	returnType: ([bitmap]) => new ArrayType(needBitmap("bitmap_to_array", bitmap!.type)),
	execute([bitmap], type, rows) {
		const setAt = setsOf(bitmap!);
		const offsets = new Uint32Array(rows + 1);
		for (let row = 0; row < rows; row++) offsets[row + 1] = offsets[row]! + setAt(row).size;
		const { column, words } = allocateWords("u64", offsets[rows]!);
		let at = 0;
		for (let row = 0; row < rows; row++) {
			setAt(row).visit((high, low) => {
				words[at++] = low;
				words[at++] = high;
				return true;
			});
		}
		const { nested } = type as ArrayType;
		const kind = (nested.createColumn() as ColumnVector).kind;
		return new ColumnArray(offsets, convertNumbers(column, kind, column.size));
	},
};

/** A function that makes a smaller set from one and two numbers. */
function subset(name: string, take: (set: BitmapSet, a: Halves, b: Halves) => BitmapSet): FunctionDefinition {
	return {
		name,
		arity: 3,
		returnType([bitmap, ...numbers]) {
			needBitmap(name, bitmap!.type);
			if (!numbers.every(({ type }) => isUnsigned(type))) {
				wrongType(
					`The second and third arguments for function ${name} must be one of [uint8, uint16, uint32, uint64] ` +
						`but one of them has type ${numbers[0]!.type.name}.`,
				);
			}
			return bitmap!.type;
		},
		execute([bitmap, a, b], type, rows) {
			const setAt = setsOf(bitmap!);
			const [first, second] = [halvesOf(a!), halvesOf(b!)];
			return stateColumn(
				type,
				Array.from({ length: rows }, (_, row) => take(setAt(row), first(row), second(row))),
			);
		},
	};
}

const toNumber = ({ high, low }: Halves): number => high * 2 ** 32 + low;

const transform: FunctionDefinition = {
	name: "bitmap_transform",
	arity: 3,
	returnType([bitmap, ...lists]) {
		needBitmap("bitmap_transform", bitmap!.type);
		for (const { type } of lists) {
			if (isArray(type) && isUnsigned(type.nested)) continue;
			wrongType(
				"The second and third arguments for function bitmap_transform must be an one of [array(uint8), array(uint16), array(uint32), array(uint64)] " +
					`but one of them has type ${type.name}.`,
			);
		}
		return bitmap!.type;
	},
	execute([bitmap, from, to], type, rows) {
		const setAt = setsOf(bitmap!);
		const listsOf = ({ column }: Argument): ((row: number) => Halves[]) => {
			const { offsets, data } = arraysOf(dataOf(column));
			const read = halvesIn(data);
			return (row) => {
				const place = column.isConst ? 0 : row;
				return Array.from({ length: offsets[place + 1]! - offsets[place]! }, (_, i) => read(offsets[place]! + i));
			};
		};
		const [old, next] = [listsOf(from!), listsOf(to!)];
		const sets = Array.from({ length: rows }, (_, row) => {
			const [wanted, replacements] = [old(row), next(row)];
			if (wanted.length !== replacements.length) throw new DbError("BAD_ARGUMENTS", "From array size and to array size mismatch");
			const set = setAt(row).clone();
			set.replace(wanted, replacements);
			return set;
		});
		return stateColumn(type, sets);
	},
};

/** A function that gives one number of a set. */
function measure(name: string, read: (set: BitmapSet) => Halves): FunctionDefinition {
	return {
		name,
		arity: 1,
		returnType([bitmap]) {
			needBitmap(name, bitmap!.type);
			return types.uint64;
		},
		execute([bitmap], _type, rows) {
			const setAt = setsOf(bitmap!);
			const { column, words } = allocateWords("u64", rows);
			for (let row = 0; row < rows; row++) {
				const { high, low } = read(setAt(row));
				words[2 * row] = low;
				words[2 * row + 1] = high;
			}
			return column;
		},
	};
}

const contains: FunctionDefinition = {
	name: "bitmap_contains",
	arity: 2,
	returnType([bitmap, number]) {
		needBitmap("bitmap_contains", bitmap!.type, "First", "");
		const { type } = number!;
		if (type.id !== "bool" && !(isInteger(type) && type.bits <= 64)) {
			wrongType(`Second argument for function bitmap_contains must be an native integer type but it has type ${type.name}`);
		}
		return types.uint8;
	},
	execute([bitmap, number], _type, rows) {
		const setAt = setsOf(bitmap!);
		const numberAt = halvesOf(number!);
		const result = new Uint8Array(rows);
		for (let row = 0; row < rows; row++) {
			const { high, low } = numberAt(row);
			result[row] = Number(setAt(row).has(high, low));
		}
		return u8Column(result);
	},
};

function checkPair(name: string, [a, b]: readonly { readonly type: DataType }[]): void {
	const first = needBitmap(name, a!.type, "First", "");
	const second = needBitmap(name, b!.type, "Second", "");
	if (first.id === second.id) return;
	wrongType(`The nested type in bitmaps must be the same, but one is ${first.name}, and the other is ${second.name}`);
}

/** A function that needs to know how many numbers two sets have in common. */
function compare(name: string, resultType: DataType, result: (common: number, a: BitmapSet, b: BitmapSet) => number): FunctionDefinition {
	return {
		name,
		arity: 2,
		returnType(args) {
			checkPair(name, args);
			return resultType;
		},
		execute([a, b], _type, rows) {
			const [left, right] = [setsOf(a!), setsOf(b!)];
			const counts = Uint32Array.from({ length: rows }, (_, row) => {
				const [x, y] = [left(row), right(row)];
				return result(x.countCommon(y), x, y);
			});
			return resultType === types.uint8 ? u8Column(Uint8Array.from(counts)) : u64Column(counts);
		},
	};
}

/** A function that makes a new set from two. */
function combine(name: string, change: (set: BitmapSet, other: BitmapSet) => void): FunctionDefinition {
	return {
		name,
		arity: 2,
		returnType(args) {
			checkPair(name, args);
			return args[0]!.type;
		},
		execute([a, b], type, rows) {
			const [left, right] = [setsOf(a!), setsOf(b!)];
			const sets = Array.from({ length: rows }, (_, row) => {
				let [x, y] = [left(row), right(row)];
				// the numbers of a short list keep their order
				if (name === "bitmap_and" && x.isLarge && !y.isLarge) [x, y] = [y, x];
				const set = x.clone();
				change(set, y);
				return set;
			});
			return stateColumn(type, sets);
		},
	};
}

register(
	build,
	toArray,
	subset("bitmap_subset_in_range", (set, start, end) => set.range(start, end)),
	subset("bitmap_subset_limit", (set, start, limit) => set.limited(start, toNumber(limit))),
	subset("sub_bitmap", (set, offset, limit) => set.part(toNumber(offset), toNumber(limit))),
	transform,
	measure("bitmap_cardinality", (set) => ({ high: 0, low: set.size })),
	measure("bitmap_min", (set) => set.least()),
	measure("bitmap_max", (set) => set.greatest()),
	contains,
	compare("bitmap_and_cardinality", types.uint64, (common) => common),
	compare("bitmap_or_cardinality", types.uint64, (common, a, b) => a.size + b.size - common),
	compare("bitmap_xor_cardinality", types.uint64, (common, a, b) => a.size + b.size - 2 * common),
	compare("bitmap_andnot_cardinality", types.uint64, (common, a) => a.size - common),
	compare("bitmap_has_all", types.uint8, (common, _, b) => Number(common === b.size)),
	compare("bitmap_has_any", types.uint8, (common) => Number(common > 0)),
	combine("bitmap_and", (set, other) => set.intersect(other)),
	combine("bitmap_or", (set, other) => set.merge(other)),
	combine("bitmap_xor", (set, other) => set.exclude(other)),
	combine("bitmap_andnot", (set, other) => set.subtract(other)),
);
