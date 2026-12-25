/** Functions of one number: `negate`, `abs`, `sign`, `bit_not`, `bit_count` and others that work alike. */
import { allocateVector, type Column, ColumnFixedString, ColumnVector, type ColumnWide, type VectorKind } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, isDecimal, isInterval, isTuple, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { wideToDouble } from "../core/extended.ts";
import {
	type BigLoop,
	bigintReader,
	convertIntegers,
	type DoubleLoop,
	type NumberShape,
	numberShape,
	runBigints,
	runBigs,
	runDoubles,
	typeOfShape,
} from "../core/numbers.ts";
import type { FunctionDefinition } from "../function.ts";
import { floatsToIntegers } from "./float-integers.ts";

export interface UnaryOperator {
	readonly name: string;
	/** The type of the result for a number. */
	readonly result: (shape: NumberShape) => DataType;
	/** Floats, and integers of up to 32 bits. The second array is not used. */
	readonly doubles: DoubleLoop;
	/** Integers of 64 bits. Without it they are rounded to doubles. */
	readonly bigs?: BigLoop;
	/** Integers of 128 and 256 bits, and decimals. */
	readonly bigints: (value: bigint, shape: NumberShape) => bigint;
	/** Takes care of columns that the loops are not made for. */
	readonly special?: (column: Column, shape: NumberShape, rows: number) => Column | undefined;
	/** Decimals are allowed, and give a decimal of the same type or a plain number. */
	readonly decimals?: "same" | "number";
	readonly intervals?: boolean;
	readonly injective?: boolean;
	readonly monotonicity?: FunctionDefinition["monotonicity"];
}

const scaledShape: Record<string, NumberShape> = {
	i32: numberShape(types.int32)!,
	i64: numberShape(types.int64)!,
	i128: numberShape(types.int128)!,
	i256: numberShape(types.int256)!,
};

function illegalType(name: string, type: DataType): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of argument of function ${name}`);
}

function runUnary(operator: UnaryOperator, column: Column, shape: NumberShape, resultType: DataType, rows: number): Column {
	const special = operator.special?.(column, shape, rows);
	if (special) return special;
	const result = isDecimal(resultType) ? shape : numberShape(resultType)!;
	if (shape.bytes > 8) {
		const read = bigintReader(column);
		return runBigints((row) => operator.bigints(read(row), shape), result.kind, rows);
	}
	const nothing = types.float64.constant(0, rows);
	const kind = result.kind as VectorKind;
	if (operator.bigs && shape.bytes === 8 && !shape.float) {
		return runBigs(operator.bigs, column, types.int64.constant(0n, rows), kind, rows);
	}
	return runDoubles(operator.doubles, column, nothing, kind, rows);
}

export function unaryFunction(operator: UnaryOperator): FunctionDefinition {
	const { name, injective, monotonicity } = operator;
	return {
		name,
		arity: 1,
		cheap: true,
		...(injective && { injective }),
		...(monotonicity && { monotonicity }),
		returnType([arg]) {
			const { type } = arg!;
			if (name === "negate" && isTuple(type)) {
				// Proton looks for the name that this function has in ClickHouse.
				throw new DbError("UNKNOWN_FUNCTION", "Unknown function tupleNegate. Maybe you meant: ['tuple_negate']");
			}
			const shape = numberShape(type);
			if (shape) return operator.result(shape);
			if (isDecimal(type) && operator.decimals) return operator.decimals === "same" ? type : operator.result(scaledShape[type.kind]!);
			if ((isInterval(type) && operator.intervals) || (type.id === "fixed_string" && name === "bit_not")) return type;
			return illegalType(name, type);
		},
		execute([arg], resultType, rows) {
			const { type } = arg!;
			const column = arg!.column.full();
			if (column instanceof ColumnFixedString) {
				return new ColumnFixedString(
					column.width,
					column.chars.map((byte) => ~byte),
				);
			}
			const shape = numberShape(type) ?? scaledShape[(column as ColumnVector).kind]!;
			return runUnary(operator, column, shape, isInterval(resultType) ? types.int64 : resultType, rows);
		},
	};
}

/** For functions of small numbers: larger integers are no different from the largest or the smallest double. */
const throughDoubles =
	(f: (value: number) => number) =>
	(value: bigint): bigint =>
		BigInt(f(wideToDouble(value)));

const increasing = { increasing: true };
const bound = (value: unknown, open: number) => (value === null ? open : Number(value));

/** Marks a type of argument that is allowed but fails as soon as there is a row. */
function failOn(
	isWrong: (shape: NumberShape) => boolean,
	code: "NOT_IMPLEMENTED" | "BAD_ARGUMENTS" | "ILLEGAL_TYPE_OF_ARGUMENT",
	text: string,
) {
	return (_column: Column, shape: NumberShape, rows: number): undefined => {
		if (rows > 0 && isWrong(shape)) throw new DbError(code, text);
	};
}

const isWide = (shape: NumberShape) => shape.bytes > 8;

const negate: UnaryOperator = {
	name: "negate",
	result: ({ signed, float, bytes }) => typeOfShape(true, float, signed || bytes >= 8 ? bytes : bytes * 2)!,
	doubles: (a, _b, out, count) => {
		for (let i = 0; i < count; i++) out[i] = -a[i]!;
	},
	bigs: (a, _b, out, count) => {
		for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, -a[i]!);
	},
	bigints: (value) => -value,
	decimals: "same",
	intervals: true,
	injective: true,
	monotonicity: () => ({ increasing: false }),
};

const abs: UnaryOperator = {
	name: "abs",
	result: ({ float, bytes }) => typeOfShape(false, float, bytes)!,
	special: (column, { signed }) => (signed ? undefined : column),
	doubles: (a, _b, out, count) => {
		for (let i = 0; i < count; i++) out[i] = Math.abs(a[i]!);
	},
	bigs: (a, _b, out, count) => {
		for (let i = 0; i < count; i++) out[i] = a[i]! < 0n ? BigInt.asIntN(64, -a[i]!) : a[i]!;
	},
	bigints: (value) => (value < 0n ? -value : value),
	decimals: "same",
	monotonicity: (_type, left, right) => {
		const from = bound(left, Number.NEGATIVE_INFINITY);
		const to = bound(right, Number.POSITIVE_INFINITY);
		return (from < 0 && to > 0) || (from > 0 && to < 0) ? undefined : { increasing: from >= 0 };
	},
};

const sign: UnaryOperator = {
	name: "sign",
	result: () => types.int8,
	doubles: (a, _b, out, count) => {
		// nan counts as positive
		for (let i = 0; i < count; i++) out[i] = a[i]! < 0 ? -1 : a[i] === 0 ? 0 : 1;
	},
	bigints: (value) => (value < 0n ? -1n : value === 0n ? 0n : 1n),
	decimals: "number",
	monotonicity: () => increasing,
};

const bitNot: UnaryOperator = {
	name: "bit_not",
	result: ({ signed, bytes }) => typeOfShape(signed, false, bytes)!,
	special: (column, shape, rows) => {
		if (!shape.float) return undefined;
		const whole = floatsToIntegers(column as ColumnVector, shape.bytes === 4 ? "i32" : "i64");
		const { data } = whole;
		const words = new Int32Array(data.buffer, data.byteOffset, (rows * shape.bytes) / 4);
		return new ColumnVector(
			whole.kind,
			data instanceof Int32Array ? words.map((word) => ~word) : new BigInt64Array(words.map((word) => ~word).buffer),
		);
	},
	doubles: (a, _b, out, count) => {
		for (let i = 0; i < count; i++) out[i] = ~a[i]!;
	},
	bigs: (a, _b, out, count) => {
		for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, ~a[i]!);
	},
	bigints: (value) => ~value,
	injective: true,
};

function countWordBits(word: number): number {
	let bits = word - ((word >>> 1) & 0x55555555);
	bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333);
	return Math.imul((bits + (bits >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

const bitCount: UnaryOperator = {
	name: "bit_count",
	result: () => types.uint8,
	// The bits as they are in memory: those of floats, and only 8 or 16 of small negative numbers.
	special: (column, { bytes }, rows) => {
		const result = new Uint8Array(rows);
		if (bytes < 4) {
			const unsigned = convertIntegers(column, bytes === 1 ? "u8" : "u16") as ColumnVector;
			for (let row = 0; row < rows; row++) result[row] = countWordBits(unsigned.data[row] as number);
			return new ColumnVector("u8", result);
		}
		const { data } = column as ColumnVector | ColumnWide;
		const words = new Int32Array(data.buffer, data.byteOffset, (rows * bytes) / 4);
		const step = bytes / 4;
		if (step === 1) for (let row = 0; row < rows; row++) result[row] = countWordBits(words[row]!);
		// Of 128 and 256 bits Proton counts only the lowest 64.
		else for (let row = 0; row < rows; row++) result[row] = countWordBits(words[row * step]!) + countWordBits(words[row * step + 1]!);
		return new ColumnVector("u8", result);
	},
	doubles: () => {},
	bigints: (value) => value,
};

/** Keeps the exponent of floats and clears the rest. */
function exponentsOnly(column: ColumnVector, single: boolean): ColumnVector {
	const data = column.data.slice();
	const words = new Int32Array(data.buffer);
	if (single) for (let i = 0; i < words.length; i++) words[i] = words[i]! & -0x800000;
	else {
		for (let i = 0; i < words.length; i += 2) {
			words[i] = 0;
			words[i + 1] = words[i + 1]! & -0x100000;
		}
	}
	return new ColumnVector(column.kind, data);
}

/** Keeps the highest bit of 64-bit integers; negative numbers become 0. */
function highestBits(column: ColumnVector): ColumnVector {
	const { words } = column;
	const result = new ColumnVector(column.kind, allocateVector(column.kind, column.size));
	const isSigned = column.kind === "i64";
	for (let at = 0; at < words.length; at += 2) {
		const low = words[at]!;
		const high = words[at + 1]!;
		if (high === 0) result.words[at] = low === 0 ? 0 : 1 << (31 - Math.clz32(low));
		else if (high > 0 || !isSigned) result.words[at + 1] = 1 << (31 - Math.clz32(high));
	}
	return result;
}

const failOnWide = failOn(isWide, "NOT_IMPLEMENTED", "round_to_exp2() for big integers is not implemented");

const roundToExp2: UnaryOperator = {
	name: "round_to_exp2",
	result: ({ signed, float, bytes }) => typeOfShape(signed, float, bytes)!,
	special: (column, shape, rows) => {
		if (shape.float) return exponentsOnly(column as ColumnVector, shape.bytes === 4);
		if (shape.bytes === 8) return highestBits(column as ColumnVector);
		return failOnWide(column, shape, rows);
	},
	doubles: (a, _b, out, count) => {
		for (let i = 0; i < count; i++) out[i] = a[i]! <= 0 ? 0 : 2 ** (31 - Math.clz32(a[i]!));
	},
	bigints: (value) => value,
	monotonicity: () => increasing,
};

const factorials = Float64Array.of(1, ...Array.from({ length: 20 }, () => 0));
for (let i = 1; i <= 20; i++) factorials[i] = factorials[i - 1]! * i;

const factorial: UnaryOperator = {
	name: "factorial",
	result: () => types.uint64,
	special: failOn(
		(shape) => shape.float || isWide(shape),
		"ILLEGAL_TYPE_OF_ARGUMENT",
		"Illegal type of argument of function factorial, should not be floating point or big int",
	),
	doubles: (a, _b, out, count) => {
		for (let i = 0; i < count; i++) {
			const value = a[i]!;
			if (value > 20) throw new DbError("BAD_ARGUMENTS", "The maximum value for the input argument of function factorial is 20");
			out[i] = value > 0 ? factorials[value]! : 1;
		}
	},
	bigints: (value) => value,
	monotonicity: () => ({ increasing: true, always: true }),
};

/** A number as C++ makes an `int` of it. */
function toInt(column: Column, shape: NumberShape): Int32Array {
	const whole = shape.float ? floatsToIntegers(column as ColumnVector, "i32") : (convertIntegers(column, "i32") as ColumnVector);
	return whole.data as Int32Array;
}

const powersOfTen = BigUint64Array.from({ length: 20 }, (_, i) => 10n ** BigInt(i));

function powerFunction(
	name: "int_exp2" | "int_exp10",
	largest: number,
	message: string,
	power: (exponent: number) => bigint,
): UnaryOperator {
	const failsOnWide = failOn(isWide, "NOT_IMPLEMENTED", message);
	return {
		name,
		result: () => types.uint64,
		special: (column, shape, rows) => {
			failsOnWide(column, shape, rows);
			return new ColumnVector("u64", BigUint64Array.from(toInt(column, shape), power));
		},
		doubles: () => {},
		bigints: (value) => value,
		injective: true,
		monotonicity: (_type, left, right) => (bound(left, -1) < 0 || bound(right, 256) > largest ? undefined : increasing),
	};
}

const intExp2 = powerFunction("int_exp2", 63, "int_exp2 not implemented for big integers", (exponent) => 1n << BigInt(exponent & 63));
const intExp10 = powerFunction("int_exp10", 19, "int_exp10 is not implemented for big integers", (exponent) =>
	exponent < 0 ? 0n : exponent > 19 ? 0xffff_ffff_ffff_ffffn : powersOfTen[exponent]!,
);

/** Finds the last of the steps that a number has reached; below the first one the result is 0. Not less than anything is nan, too. */
function stepsFunction(name: string, type: DataType, steps: readonly number[], values: readonly number[]): UnaryOperator {
	const last = values[values.length - 1]!;
	const valueOf = (value: number) => {
		for (let i = 0; i < steps.length; i++) if (value < steps[i]!) return i === 0 ? 0 : values[i - 1]!;
		return last;
	};
	return {
		name,
		result: () => type,
		doubles: (a, _b, out, count) => {
			for (let i = 0; i < count; i++) out[i] = valueOf(a[i]!);
		},
		bigints: throughDoubles(valueOf),
		monotonicity: () => increasing,
	};
}

const ages = stepsFunction("round_age", types.uint8, [1, 18, 25, 35, 45, 55], [17, 18, 25, 35, 45, 55]);
const lengths = [1, 10, 30, 60, 120, 180, 240, 300, 600, 1200, 1800, 3600, 7200, 18000, 36000];
const durations = stepsFunction("round_duration", types.uint16, lengths, lengths);

/** The two lowest bits tell whether a condition can be true and whether it can be false. */
const swapLastTwo: UnaryOperator = {
	name: "__bit_swap_last_two",
	result: () => types.uint8,
	special: failOn((shape) => shape.kind !== "u8", "BAD_ARGUMENTS", "It's a bug! Only UInt8 type is supported by __bitSwapLastTwo"),
	doubles: (a, _b, out, count) => {
		for (let i = 0; i < count; i++) out[i] = ((a[i]! & 1) << 1) | ((a[i]! >> 1) & 1);
	},
	bigints: (value) => value,
	injective: true,
};

const wrapCondition: UnaryOperator = {
	name: "__bit_wrapper_func",
	result: () => types.uint8,
	special: failOn((shape) => shape.float, "BAD_ARGUMENTS", "It's a bug! Only integer types are supported by __bit_wrapper_func"),
	doubles: (a, _b, out, count) => {
		for (let i = 0; i < count; i++) out[i] = a[i] === 0 ? 2 : 1;
	},
	bigints: (value) => (value === 0n ? 2n : 1n),
	injective: true,
};

const operators = [
	...[negate, abs, sign, bitNot, bitCount, roundToExp2, factorial, intExp2, intExp10],
	...[ages, durations, swapLastTwo, wrapCondition],
];

register(...operators.map(unaryFunction));
