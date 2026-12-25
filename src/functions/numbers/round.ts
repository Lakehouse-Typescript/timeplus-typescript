/** `round`, `round_bankers`, `floor`, `ceil`, `trunc` and `round_down`. */
import {
	allocateVector,
	type Column,
	type ColumnArray,
	type ColumnConst,
	ColumnVector,
	ColumnWide,
	isVectorKind,
	type NumberArray,
	type VectorKind,
	vectorWidth,
	type WideKind,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { ArrayType, type DataType, getLeastSupertype, isDecimal } from "../../types/index.ts";
import { castColumn } from "../core/cast.ts";
import { columnName } from "../core/convert-numbers.ts";
import { register } from "../core/define.ts";
import { bigintReader, numberShape, runBigints, wrapBigint } from "../core/numbers.ts";
import { type Argument, constantValue, type FunctionDefinition } from "../function.ts";

type Mode = "round" | "bankers" | "floor" | "ceil" | "trunc";

const isNumeric = (type: DataType) => numberShape(type) !== undefined || isDecimal(type);

/** Above this all doubles are whole numbers. */
const noFraction = 2 ** 52;

/** Rounds to the nearest whole number, halves to the even one. The sign of zero stays. */
function nearest(value: number): number {
	const size = Math.abs(value);
	if (!(size < noFraction)) return value;
	const whole = size + noFraction - noFraction;
	return whole === 0 ? value * 0 : value < 0 ? -whole : whole;
}

type FloatLoop = (values: Float64Array | Float32Array) => void;

const wholeLoops: Record<Mode, FloatLoop> = {
	round: roundAll,
	bankers: roundAll,
	floor: (values) => {
		for (let i = 0; i < values.length; i++) values[i] = Math.floor(values[i]!);
	},
	ceil: (values) => {
		for (let i = 0; i < values.length; i++) values[i] = Math.ceil(values[i]!);
	},
	trunc: (values) => {
		for (let i = 0; i < values.length; i++) values[i] = Math.trunc(values[i]!);
	},
};

function roundAll(values: Float64Array | Float32Array): void {
	for (let i = 0; i < values.length; i++) values[i] = nearest(values[i]!);
}

/** `10 ** digits` as Proton has it: with 20 digits and more it is the largest number of 64 bits. */
const powerOfTen = (digits: number): bigint => (digits > 19 ? 0xffff_ffff_ffff_ffffn : 10n ** BigInt(digits));

/** Floats are multiplied or divided, rounded, and brought back. All steps have the precision of the type. */
function roundFloats(column: ColumnVector, digits: number, mode: Mode): ColumnVector {
	const values = column.data.slice() as Float64Array | Float32Array;
	const power = Number(powerOfTen(Math.abs(digits)));
	const scale = column.kind === "f32" ? Math.fround(power) : power;
	if (digits > 0) for (let i = 0; i < values.length; i++) values[i] = values[i]! * scale;
	else if (digits < 0) for (let i = 0; i < values.length; i++) values[i] = values[i]! / scale;
	wholeLoops[mode](values);
	if (digits > 0) for (let i = 0; i < values.length; i++) values[i] = values[i]! / scale;
	else if (digits < 0) for (let i = 0; i < values.length; i++) values[i] = values[i]! * scale;
	return new ColumnVector(column.kind, values);
}

/** Rounds an integer to a multiple of `scale`. Each step is cut to the size of the type, and so are results that do not fit. */
function roundInteger(value: bigint, scale: bigint, mode: Mode, wrap: (value: bigint) => bigint): bigint {
	let x = value;
	if (mode === "floor") x = x < 0n ? wrap(x - (scale - 1n)) : x;
	else if (mode === "ceil") x = x >= 0n ? wrap(x + (scale - 1n)) : x;
	else if (mode !== "trunc") {
		if (x < 0n) x = wrap(x - scale);
		const middle = wrap(x + scale / 2n);
		const quotient = middle / scale;
		if (mode === "round" || quotient * scale !== middle) return wrap(quotient * scale);
		return wrap(((quotient + (x < 0n ? 1n : 0n)) & ~1n) * scale);
	}
	return wrap((x / scale) * scale);
}

/** The same for integers of up to 32 bits. Storing into an array of their type cuts the steps to their size. */
function roundSmall(source: NumberArray, kind: VectorKind, scale: number, mode: Mode): NumberArray {
	const rows = source.length;
	const moved = allocateVector(kind, rows) as NumberArray;
	const result = allocateVector(kind, rows) as NumberArray;
	if (mode === "trunc") moved.set(source);
	else if (mode === "floor") for (let i = 0; i < rows; i++) moved[i] = source[i]! < 0 ? source[i]! - (scale - 1) : source[i]!;
	else if (mode === "ceil") for (let i = 0; i < rows; i++) moved[i] = source[i]! >= 0 ? source[i]! + (scale - 1) : source[i]!;
	else {
		for (let i = 0; i < rows; i++) moved[i] = source[i]! < 0 ? source[i]! - scale : source[i]!;
		// Numbers of 8 and 16 bits are added as 32-bit ones.
		const middles = kind === "u32" ? new Uint32Array(rows) : new Int32Array(rows);
		const half = scale / 2;
		for (let i = 0; i < rows; i++) middles[i] = moved[i]! + half;
		if (mode === "round") {
			for (let i = 0; i < rows; i++) result[i] = Math.trunc(middles[i]! / scale) * scale;
			return result;
		}
		for (let i = 0; i < rows; i++) {
			const quotient = Math.trunc(middles[i]! / scale);
			const isHalf = quotient * scale === middles[i]!;
			result[i] = (isHalf ? 2 * Math.floor((quotient + (moved[i]! < 0 ? 1 : 0)) / 2) : quotient) * scale;
		}
		return result;
	}
	for (let i = 0; i < rows; i++) result[i] = Math.trunc(moved[i]! / scale) * scale;
	return result;
}

/** Rounds integers to multiples of a power of ten. */
function roundIntegers(column: Column, scale: bigint, mode: Mode): Column {
	const kind = column.kind as VectorKind | WideKind;
	const most = (1n << BigInt(vectorWidth[kind] * 8 - (kind.startsWith("u") ? 0 : 1))) - 1n;
	if (scale > most) return numbersOfZero(kind, column.size);
	if (vectorWidth[kind] <= 4) {
		return new ColumnVector(
			kind as VectorKind,
			roundSmall((column as ColumnVector).data as NumberArray, kind as VectorKind, Number(scale), mode),
		);
	}
	const read = bigintReader(column);
	const wrap = (value: bigint) => wrapBigint(value, kind);
	if (kind !== "i64" && kind !== "u64") return runBigints((row) => roundInteger(read(row), scale, mode, wrap), kind, column.size);
	const result = new ColumnVector(kind, allocateVector(kind, column.size));
	const source = (column as ColumnVector).words;
	const target = result.words;
	const step = Number(scale);
	for (let row = 0; row < column.size; row++) {
		const high = source[2 * row + 1]!;
		const value = (kind === "i64" ? high : high >>> 0) * 0x1_0000_0000 + (source[2 * row]! >>> 0);
		// While all steps are exact in doubles, no bigint is needed.
		if (value < noFraction && value > -noFraction && step < noFraction) {
			const rounded = roundDouble(value, step, mode);
			target[2 * row] = rounded;
			target[2 * row + 1] = Math.floor(rounded / 0x1_0000_0000);
		} else (result.data as BigInt64Array)[row] = roundInteger(read(row), scale, mode, wrap);
	}
	return result;
}

function roundDouble(value: number, step: number, mode: Mode): number {
	if (mode === "trunc") return value - (value % step);
	if (mode === "floor") return Math.floor(value / step) * step;
	if (mode === "ceil") return Math.ceil(value / step) * step;
	const x = value < 0 ? value - step : value;
	const middle = x + step / 2;
	const rest = middle % step;
	const quotient = (middle - rest) / step;
	return (rest === 0 && mode === "bankers" ? 2 * Math.floor((quotient + (x < 0 ? 1 : 0)) / 2) : quotient) * step;
}

function numbersOfZero(kind: VectorKind | WideKind, rows: number): Column {
	if (isVectorKind(kind)) return new ColumnVector(kind, allocateVector(kind, rows));
	return new ColumnWide(kind, new BigUint64Array((rows * vectorWidth[kind]) / 8));
}

const largestDigits = 0x7fff;

/** The number of digits after the point to keep; negative for zeros before it. */
function digitsOf(arg: Argument | undefined): number {
	if (!arg) return 0;
	const shape = numberShape(arg.type);
	if (!shape || shape.float || shape.bytes > 8) {
		throw new DbError("ILLEGAL_COLUMN", "Scale argument for rounding functions must have integer type");
	}
	const digits = Number(BigInt.asIntN(64, BigInt(constantValue(arg) as number | bigint)));
	if (digits > largestDigits || digits < -largestDigits - 1) {
		throw new DbError("ARGUMENT_OUT_OF_BOUND", "Scale argument for rounding function is too large");
	}
	return digits;
}

function roundingFunction(name: string, mode: Mode, options: Partial<FunctionDefinition> = {}): FunctionDefinition {
	return {
		name,
		...options,
		constantArguments: [1],
		cheap: true,
		monotonicity: () => ({ increasing: true, always: true }),
		returnType(args) {
			if (args.length !== 1 && args.length !== 2) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Number of arguments for function ${name} doesn't match: passed ${args.length}, should be 1 or 2`,
				);
			}
			const { type } = args[0]!;
			if (!args.every((arg) => isNumeric(arg.type))) {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of argument of function ${name}`);
			}
			return type;
		},
		execute([arg, scale], _resultType, rows) {
			const { type } = arg!;
			const digits = digitsOf(scale);
			const column = arg!.column.full();
			if (rows === 0) return column;
			if (isDecimal(type)) {
				const dropped = ((type.scale - digits) << 16) >> 16;
				// With more digits than the type can have nothing is left.
				return dropped <= 0 ? column : roundIntegers(column, 10n ** BigInt(Math.min(dropped, 100)), mode);
			}
			if (column.kind === "f64" || column.kind === "f32") return roundFloats(column as ColumnVector, digits, mode);
			if (Math.abs(digits) > 19) throw new DbError("BAD_ARGUMENTS", "Unexpected 'scale' parameter passed to function");
			return digits >= 0 ? column : roundIntegers(column, powerOfTen(-digits), mode);
		},
	};
}

/** The largest of the sorted bounds that is not above the value, or else the smallest bound. */
function roundToBounds<T extends number | bigint>(values: ArrayLike<T>, bounds: readonly T[], result: { [row: number]: T }): void {
	const count = bounds.length;
	if (count < 32) {
		// As in Proton the search goes on from the last result; only nan can tell the difference.
		let at = count >> 1;
		for (let row = 0; row < values.length; row++) {
			const value = values[row]!;
			if (bounds[at]! < value) {
				while (at < count && bounds[at]! <= value) at++;
				if (at > 0) at--;
			} else while (bounds[at]! > value && at > 0) at--;
			result[row] = bounds[at]!;
		}
		return;
	}
	for (let row = 0; row < values.length; row++) {
		const value = values[row]!;
		let low = 0;
		let high = count;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (value < bounds[middle]!) high = middle;
			else low = middle + 1;
		}
		result[row] = bounds[Math.max(low - 1, 0)]!;
	}
}

const roundDown: FunctionDefinition = {
	name: "round_down",
	arity: 2,
	constantArguments: [1],
	cheap: true,
	returnType([number, bounds]) {
		const { type } = number!;
		const illegal = (message: string) => new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
		if (!isNumeric(type)) throw illegal(`Unsupported type ${type.name} of first argument of function round_down, must be numeric type`);
		const list = bounds!.type;
		if (!(list instanceof ArrayType)) throw illegal("Second argument of function round_down, must be array of boundaries to round to");
		if (!isNumeric(list.nested)) throw illegal("Elements of array of second argument of function round_down must be numeric type");
		return getLeastSupertype([type, list.nested]);
	},
	execute([number, bounds], resultType, rows, context) {
		const column = castColumn(number!.column.full(), number!.type, resultType, context);
		const lists = castColumn((bounds!.column as ColumnConst).data, bounds!.type, new ArrayType(resultType), context).full() as ColumnArray;
		const values = lists.data.toArray() as (number | bigint)[];
		if (values.length === 0) throw new DbError("BAD_ARGUMENTS", "Empty array is illegal for boundaries in round_down function");
		const kind = column.kind as VectorKind | WideKind;
		if (vectorWidth[kind] > 16 || (vectorWidth[kind] === 16 && !isDecimal(resultType))) {
			throw new DbError("ILLEGAL_COLUMN", `Illegal column ${columnName(column, resultType)} of first argument of function round_down`);
		}
		const sorted = [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		if (column instanceof ColumnWide) {
			const result: bigint[] = [];
			roundToBounds(column.toArray() as bigint[], sorted as bigint[], result);
			return runBigints((row) => result[row]!, kind, rows);
		}
		const result = allocateVector(kind as VectorKind, rows) as Float64Array;
		roundToBounds((column as ColumnVector).data as Float64Array, sorted as number[], result);
		return new ColumnVector(kind as VectorKind, result);
	},
};

register(
	roundingFunction("round", "round"),
	roundingFunction("round_bankers", "bankers", { anyCase: false }),
	roundingFunction("floor", "floor"),
	roundingFunction("ceil", "ceil", { aliases: ["ceiling"] }),
	roundingFunction("trunc", "trunc", { aliases: ["truncate"] }),
	roundDown,
);
