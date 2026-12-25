import { allocateVector, type Column, ColumnArray, ColumnMap, ColumnTuple, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { castColumn } from "../../interpreter/cast.ts";
import { type DataType, type IntegerType, isArray, isInteger, isMap, isNullable, TupleType } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { FunctionDefinition } from "../function.ts";
import { allocateWords, arraysOf, fixedRows, sameOffsets } from "./support.ts";

const MAX_DISTANCE = 2n ** 30n;

function wrongType(message: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Function map_populate_series ${message}`);
}

function badArguments(message: string): never {
	throw new DbError("BAD_ARGUMENTS", `Function map_populate_series ${message}`);
}

const isWholeNumber = (type: DataType): boolean => isInteger(type) || type.id === "bool";

function checkTypes(key: DataType, value: DataType, max: DataType | undefined): void {
	if (!isWholeNumber(key) || !isWholeNumber(value)) {
		wrongType(`key argument should be of signed or unsigned integer type. Actual type ${key.name}`);
	}
	if (!max) return;
	if (isNullable(max)) wrongType(`max key argument can not be nullable. Actual type ${max.name}`);
	if (!isWholeNumber(max)) {
		wrongType(`max key should be of signed or unsigned integer type. Actual type ${key.name}, max type ${max.name}.`);
	}
}

/** Rows of consecutive integers of the type of a column: from the one at `starts[row]` on as many as the offsets tell. */
function consecutive(column: Column, type: IntegerType, starts: Uint32Array, offsets: Uint32Array): Column {
	const total = offsets.at(-1)!;
	const { data, width } = fixedRows(column)!;
	if (column instanceof ColumnVector && column.data.BYTES_PER_ELEMENT < 8) {
		const result = allocateVector(column.kind, total) as Int32Array;
		for (let row = 0; row < starts.length; row++) {
			const start = data[starts[row]!]! - offsets[row]!;
			for (let i = offsets[row]!; i < offsets[row + 1]!; i++) result[i] = start + i;
		}
		return new ColumnVector(column.kind, result);
	}
	const result = allocateWords(type.kind as "i64", total);
	for (let row = 0; row < starts.length; row++) {
		for (let i = offsets[row]!; i < offsets[row + 1]!; i++) {
			let carry = i - offsets[row]!;
			for (let k = 0; k < width; k++) {
				const sum = (data[starts[row]! * width + k]! >>> 0) + carry;
				result.words[i * width + k] = sum;
				carry = sum > 4294967295 ? 1 : 0;
			}
		}
	}
	return result.column;
}

/** Adds the missing integers between the least and the greatest key of a map, or up to a given one. Their values are 0. */
const populateSeries: FunctionDefinition = {
	name: "map_populate_series",
	returnType(args) {
		if (args.length === 0 || args.length > 3) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				"Function map_populate_series accepts at least one map or two arrays arguments, and optional max key argument",
			);
		}
		const [first, second, third] = args.map(({ type }) => type) as [DataType, DataType?, DataType?];
		if (isMap(first)) {
			checkTypes(first.key, first.value, second);
			return first;
		}
		if (!isArray(first)) return wrongType(`only accepts one map or arrays, but got ${first.name}`);
		if (!second || !isArray(second)) {
			return badArguments("if array argument is passed as key, additional array argument as value must be passed");
		}
		checkTypes(first.nested, second.nested, third);
		return new TupleType([first, second]);
	},
	execute(args, _type, rows, context) {
		const [first, second] = args.map(({ column }) => column.full());
		const givesMap = first instanceof ColumnMap;
		const pairs = givesMap ? arraysOf(first.nested) : undefined;
		const lists = pairs ? undefined : [arraysOf(first!), arraysOf(second!)];
		const { offsets } = pairs ?? lists![0]!;
		if (lists && !sameOffsets(lists[1]!.offsets, offsets)) badArguments("key and value array should have same amount of elements");
		const [keys, values] = (pairs ? (pairs.data as ColumnTuple).elements : lists!.map(({ data }) => data)) as [Column, Column];
		const { type } = args[0]!;
		const keyType = isMap(type) ? type.key : (type as unknown as { nested: DataType }).nested;
		const max = args[pairs ? 1 : 2];
		const maxKeys =
			max && (max.type.equals(keyType) ? max.column.full() : castColumn(max.column.full(), max.type, keyType, context, "accurate"));

		// The rows with the least and the greatest key, and how many keys there are from one to the other
		const starts = new Uint32Array(rows);
		const resultOffsets = new Uint32Array(rows + 1);
		for (let row = 0; row < rows; row++) {
			let least = offsets[row]!;
			let greatest = least;
			for (let i = least + 1; i < offsets[row + 1]!; i++) {
				if (keys.compare(i, keys, least, 1) < 0) least = i;
				if (keys.compare(i, keys, greatest, 1) > 0) greatest = i;
			}
			starts[row] = least;
			resultOffsets[row + 1] = resultOffsets[row]!;
			if (offsets[row] === offsets[row + 1]) continue;
			const distance = BigInt((maxKeys ? maxKeys.get(row) : keys.get(greatest)) as bigint) - BigInt(keys.get(least) as bigint);
			if (distance < 0n) continue;
			if (distance > MAX_DISTANCE) {
				throw new DbError("TOO_LARGE_ARRAY_SIZE", "Function map_populate_series too large array size in the result");
			}
			resultOffsets[row + 1]! += Number(distance) + 1;
		}

		// Of equal keys the one with the least value counts.
		const { data: words, width } = fixedRows(keys)!;
		const mask = -1 >>> Math.max(0, 32 - words.BYTES_PER_ELEMENT * 8);
		const taken = new Int32Array(resultOffsets[rows]!).fill(-1);
		for (let row = 0; row < rows; row++) {
			for (let i = offsets[row]!; i < offsets[row + 1]!; i++) {
				if (maxKeys && keys.compare(i, maxKeys, row, 1) > 0) continue;
				const place = resultOffsets[row]! + (((words[i * width]! - words[starts[row]! * width]!) & mask) >>> 0);
				const other = taken[place]!;
				if (other < 0 || values.compare(i, values, other, 1) < 0) taken[place] = i;
			}
		}
		const newKeys = consecutive(keys, keyType as IntegerType, starts, resultOffsets);
		const newValues = values.gather(taken);
		if (givesMap) return ColumnMap.from(resultOffsets, newKeys, newValues);
		return new ColumnTuple([new ColumnArray(resultOffsets, newKeys), new ColumnArray(resultOffsets, newValues)], rows);
	},
};

register(populateSeries);
