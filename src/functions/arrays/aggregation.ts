import { type Column, type ColumnArray, ColumnConst, ColumnVector, ColumnWide } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	type DataType,
	DateTime64Type,
	DateTimeType,
	DecimalType,
	isDateOrDateTime,
	isDateTime,
	isDateTime64,
	isDecimal,
	types,
} from "../../types/index.ts";
import { register } from "../core/define.ts";
import { wideToDouble } from "../core/extended.ts";
import { bigintReader, type NumberShape, numberShape, runBigints } from "../core/numbers.ts";
import { columnTypeName } from "../core/structure.ts";
import { type MappedFunction, mappedFunction } from "./mapped.ts";

/** `array_sum`, `array_min`, `array_max`, `array_avg` and `array_product`. */

type Operation = "min" | "max" | "sum" | "avg" | "product";

/** Types that a sum can be asked for, although there may be no loop for their values. */
const accepted = new Set(["string", "fixed_string", "uuid", "ipv4", "ipv6", "enum8", "enum16"]);

function resultType(operation: Operation, type: DataType): DataType {
	const isFloatResult = operation === "avg" || operation === "product";
	const shape = numberShape(type);
	if (isDateOrDateTime(type)) {
		if (operation === "min" || operation === "max") {
			if (isDateTime(type)) return new DateTimeType(type.timeZone);
			if (isDateTime64(type)) return new DateTime64Type(type.scale, type.timeZone);
			return type;
		}
	} else if (isFloatResult) {
		if (shape || isDecimal(type) || accepted.has(type.id)) return types.float64;
	} else if (isDecimal(type)) {
		if (operation !== "sum") return DecimalType.widest(type.id, type.scale);
		return DecimalType.widest(type.id === "decimal256" ? "decimal256" : "decimal128", type.scale);
	} else if (shape) {
		if (operation !== "sum") return type.id === "bool" ? types.uint8 : type;
		if (shape.float) return types.float64;
		return shape.bytes > 8 ? type : shape.signed ? types.int64 : types.uint64;
	}
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `array aggregation function cannot be performed on type ${type.name}`);
}

/** Elements that are added at once: the sum of their halves is exact in doubles. */
const most = 1 << 20;

type Sums = { low: number; high: number };

function addWords(words: Int32Array, start: number, end: number, signed: boolean, sums: Sums): void {
	let low = 0;
	let high = 0;
	for (let i = start; i < end; i++) {
		low += words[2 * i]! >>> 0;
		high += words[2 * i + 1]!;
	}
	if (!signed) for (let i = start; i < end; i++) if (words[2 * i + 1]! < 0) high += 4294967296;
	sums.low = low;
	sums.high = high;
}

function addSmall(data: ArrayLike<number>, start: number, end: number): number {
	let sum = 0;
	for (let i = start; i < end; i++) sum += data[i]!;
	return sum;
}

/** The exact sum of integers of up to 64 bits, in two halves whose sizes are not limited to 32 bits. Longer arrays give a bigint. */
function integerSum(column: ColumnVector, signed: boolean): (start: number, end: number, sums: Sums) => void {
	const { data } = column;
	if (column.kind === "i64" || column.kind === "u64") {
		const { words } = column;
		return (start, end, sums) => addWords(words, start, end, signed, sums);
	}
	return (start, end, sums) => {
		sums.low = addSmall(data as Uint32Array, start, end);
		sums.high = 0;
	};
}

function toBigint({ low, high }: Sums): bigint {
	return BigInt(high) * 4294967296n + BigInt(low);
}

/** Calls `store` with the exact sum of each array, or `storeLarge` if it is long. */
function sumIntegers(
	{ offsets, size }: ColumnArray,
	column: ColumnVector,
	signed: boolean,
	store: (row: number, sums: Sums) => void,
	storeLarge: (row: number, sum: bigint) => void,
): void {
	const add = integerSum(column, signed);
	const sums: Sums = { low: 0, high: 0 };
	for (let row = 0; row < size; row++) {
		const start = offsets[row]!;
		const end = offsets[row + 1]!;
		if (end - start <= most) {
			add(start, end, sums);
			store(row, sums);
			continue;
		}
		let total = 0n;
		for (let from = start; from < end; from += most) {
			add(from, Math.min(from + most, end), sums);
			total += toBigint(sums);
		}
		storeLarge(row, total);
	}
}

const lowest = -(2 ** 63);

/** The double of a sum of halves after it was cut to 64 bits. */
function wrappedDouble({ low, high }: Sums, signed: boolean): number {
	const sum = high * 4294967296 + low;
	if (signed ? sum >= lowest / 2 && sum <= -lowest / 2 : sum <= -lowest) return sum;
	const total = toBigint({ low, high });
	return Number(signed ? BigInt.asIntN(64, total) : BigInt.asUintN(64, total));
}

/** Sums in 64 bits as a column, or as doubles that are divided by the number of elements. */
function sum64(array: ColumnArray, column: ColumnVector, signed: boolean, average: boolean): Column {
	const { size, offsets } = array;
	if (average) {
		const out = new Float64Array(size);
		const divide = (row: number, sum: number) => {
			const count = offsets[row + 1]! - offsets[row]!;
			out[row] = count === 0 ? 0 : sum / count;
		};
		sumIntegers(
			array,
			column,
			signed,
			(row, sums) => divide(row, wrappedDouble(sums, signed)),
			(row, sum) => divide(row, Number(signed ? BigInt.asIntN(64, sum) : BigInt.asUintN(64, sum))),
		);
		return new ColumnVector("f64", out);
	}
	const kind = signed ? "i64" : "u64";
	const data = signed ? new BigInt64Array(size) : new BigUint64Array(size);
	const result = new ColumnVector(kind, data);
	const { words } = result;
	sumIntegers(
		array,
		column,
		signed,
		(row, { low, high }) => {
			words[2 * row] = low;
			words[2 * row + 1] = high + Math.floor(low / 4294967296);
		},
		(row, sum) => {
			data[row] = sum;
		},
	);
	return result;
}

/** Adds floats one by one in doubles. */
function sumFloats({ offsets, size }: ColumnArray, data: ArrayLike<number>, average: boolean): Column {
	const out = new Float64Array(size);
	for (let row = 0; row < size; row++) {
		const start = offsets[row]!;
		const end = offsets[row + 1]!;
		if (start === end) continue;
		let sum = data[start]!;
		for (let i = start + 1; i < end; i++) sum += data[i]!;
		out[row] = average ? sum / (end - start) : sum;
	}
	return new ColumnVector("f64", out);
}

/** Folds each array with bigints that lose what does not fit. */
function foldBigints(
	{ offsets }: ColumnArray,
	column: Column,
	bits: { signed: boolean; bits: number },
	step: (total: bigint, value: bigint) => bigint,
): (row: number) => bigint {
	const read = bigintReader(column);
	const cut = bits.signed ? BigInt.asIntN : BigInt.asUintN;
	return (row) => {
		const end = offsets[row + 1]!;
		let i = offsets[row]!;
		if (i === end) return 0n;
		let total = read(i);
		for (i++; i < end; i++) total = cut(bits.bits, step(total, read(i)));
		return total;
	};
}

const plus = (a: bigint, b: bigint): bigint => a + b;
const times = (a: bigint, b: bigint): bigint => a * b;

/** Products of integers of up to 64 bits: in doubles as long as they are exact. */
function multiplySmall(array: ColumnArray, column: ColumnVector, signed: boolean): Column {
	const { offsets, size } = array;
	const out = new Float64Array(size);
	const large = foldBigints(array, column, { signed, bits: 64 }, times);
	const { data } = column;
	const isBig = column.kind === "i64" || column.kind === "u64";
	for (let row = 0; row < size; row++) {
		const start = offsets[row]!;
		const end = offsets[row + 1]!;
		if (start === end) continue;
		let product = 1;
		for (let i = start; i < end && Math.abs(product) <= Number.MAX_SAFE_INTEGER; i++) product *= Number(data[i]!);
		out[row] = Math.abs(product) <= Number.MAX_SAFE_INTEGER && !isBig ? product + 0 : Number(large(row));
	}
	return new ColumnVector("f64", out);
}

function multiplyFloats({ offsets, size }: ColumnArray, data: ArrayLike<number>): Column {
	const out = new Float64Array(size);
	for (let row = 0; row < size; row++) {
		const start = offsets[row]!;
		const end = offsets[row + 1]!;
		if (start === end) continue;
		let product = data[start]!;
		for (let i = start + 1; i < end; i++) product *= data[i]!;
		out[row] = product;
	}
	return new ColumnVector("f64", out);
}

/** Rows of the smallest or largest elements, -1 for empty arrays. A nan at the beginning stays, others are passed over. */
function extremeRows({ offsets, size }: ColumnArray, column: Column, isMax: boolean): Int32Array {
	const rows = new Int32Array(size);
	const data = column instanceof ColumnVector ? (column.data as ArrayLike<number>) : undefined;
	for (let row = 0; row < size; row++) {
		const start = offsets[row]!;
		const end = offsets[row + 1]!;
		if (start === end) {
			rows[row] = -1;
			continue;
		}
		let best = start;
		if (data) {
			let value = data[start]!;
			for (let i = start + 1; i < end; i++) {
				const other = data[i]!;
				if (isMax ? other > value : other < value) {
					value = other;
					best = i;
				}
			}
		} else {
			for (let i = start + 1; i < end; i++) {
				const order = column.compare(i, column, best, 1);
				if (isMax ? order > 0 : order < 0) best = i;
			}
		}
		rows[row] = best;
	}
	return rows;
}

function scaledProduct(value: bigint, scale: number, bits: number): number {
	if (scale > (bits === 128 ? 38 : 76)) throw new DbError("ARGUMENT_OUT_OF_BOUND", `Scale ${scale} is out of bounds`);
	return scale === 0 ? wideToDouble(value) : wideToDouble(value) / wideToDouble(10n ** BigInt(scale));
}

function aggregateDecimals(operation: Operation, array: ColumnArray, column: Column, type: DecimalType): Column {
	const { offsets, size } = array;
	const bits = type.id === "decimal256" ? 256 : 128;
	const kind = bits === 256 ? "i256" : "i128";
	const fold = foldBigints(array, column, { signed: true, bits }, operation === "product" ? times : plus);
	if (operation === "sum") {
		if (column instanceof ColumnWide) return runBigints(fold, kind, size);
		const sums = new Array<bigint>(size);
		sumIntegers(
			array,
			column as ColumnVector,
			true,
			(row, halves) => {
				sums[row] = toBigint(halves);
			},
			(row, sum) => {
				sums[row] = sum;
			},
		);
		return runBigints((row) => sums[row]!, kind, size);
	}
	const out = new Float64Array(size);
	for (let row = 0; row < size; row++) {
		const count = offsets[row + 1]! - offsets[row]!;
		if (count === 0) continue;
		const value = fold(row);
		out[row] =
			operation === "avg" ? scaledProduct(value / BigInt(count), type.scale, bits) : scaledProduct(value, type.scale * count, bits);
	}
	return new ColumnVector("f64", out);
}

/** The result if the lambda gives the same for all elements. It is that value even for an empty array, but for a sum. */
function aggregateConstant(operation: Operation, { offsets, size }: ColumnArray, column: Column, type: DataType, result: DataType): Column {
	if (operation === "min" || operation === "max") return new ColumnConst(column, size);
	const count = (row: number): number => offsets[row + 1]! - offsets[row]!;
	const shape = numberShape(type);
	const value = column.get(0) as number | bigint;
	if (shape?.float) {
		const data = new Float64Array(size);
		for (let row = 0; row < size; row++) {
			let total = value as number;
			if (operation === "sum") total *= count(row);
			else if (operation === "product") for (let i = 1; i < count(row); i++) total *= value as number;
			data[row] = total;
		}
		return new ColumnVector("f64", data);
	}
	const signed = shape?.signed ?? true;
	const bits = isDecimal(type) ? (type.id === "decimal256" ? 256 : 128) : Math.max(shape?.bytes ?? 8, 8) * 8;
	const cut = signed ? BigInt.asIntN : BigInt.asUintN;
	const x = BigInt(value);
	if (operation === "sum") return runBigints((row) => cut(bits, x * BigInt(count(row))), (result as DecimalType).kind, size);
	const scale = isDecimal(type) ? type.scale : 0;
	const data = new Float64Array(size);
	for (let row = 0; row < size; row++) {
		let total = x;
		if (operation === "product") for (let i = 1; i < count(row); i++) total = cut(bits, total * x);
		data[row] = scaledProduct(total, operation === "avg" ? scale : scale * count(row), bits);
	}
	return new ColumnVector("f64", data);
}

function aggregateNumbers(operation: Operation, array: ColumnArray, column: Column, { float, signed, bytes, kind }: NumberShape): Column {
	const average = operation === "avg";
	if (float) {
		const data = (column as ColumnVector).data as Float64Array;
		return operation === "product" ? multiplyFloats(array, data) : sumFloats(array, data, average);
	}
	if (bytes <= 8) {
		return operation === "product"
			? multiplySmall(array, column as ColumnVector, signed)
			: sum64(array, column as ColumnVector, signed, average);
	}
	const fold = foldBigints(array, column, { signed, bits: bytes * 8 }, operation === "product" ? times : plus);
	if (operation === "sum") return runBigints(fold, kind, array.size);
	const data = new Float64Array(array.size);
	for (let row = 0; row < data.length; row++) {
		const count = array.lengthAt(row);
		if (count > 0) data[row] = average ? wideToDouble(fold(row)) / count : wideToDouble(fold(row));
	}
	return new ColumnVector("f64", data);
}

function aggregate(operation: Operation, array: ColumnArray, mapped: Column, type: DataType, result: DataType): Column {
	const column = mapped instanceof ColumnConst ? mapped.data : mapped;
	// Enums are added as the integers that they are.
	const shape =
		numberShape(type) ?? (type.id === "enum8" ? numberShape(types.int8) : type.id === "enum16" ? numberShape(types.int16) : undefined);
	if (!shape && !isDecimal(type) && !isDateOrDateTime(type)) {
		throw new DbError("ILLEGAL_COLUMN", `Unexpected column for array_sum: ${columnTypeName(type)}`);
	}
	if (mapped instanceof ColumnConst) return aggregateConstant(operation, array, column, type, result);
	if (operation === "min" || operation === "max") return column.gather(extremeRows(array, column, operation === "max"));
	return isDecimal(type) ? aggregateDecimals(operation, array, column, type) : aggregateNumbers(operation, array, column, shape!);
}

const aggregation = (operation: Operation): MappedFunction => ({
	name: `array_${operation}`,
	resultType: (mapped) => resultType(operation, mapped),
	execute: (array, mapped, { mappedType, resultType: result }) => aggregate(operation, array, mapped, mappedType, result),
});

register(...(["min", "max", "sum", "avg", "product"] as const).map((operation) => mappedFunction(aggregation(operation))));
