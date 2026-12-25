import {
	allocateVector,
	type Column,
	ColumnNullable,
	ColumnVector,
	ColumnWide,
	isVectorKind,
	type NumberArray,
	type VectorKind,
	vectorWidth,
	type WideKind,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, type DateTime64Type, type DecimalType, isDateTime64, isDecimal, types } from "../../types/index.ts";
import { multiplyDoubles } from "./arithmetic-loops.ts";
import { floatToWide, wideToDouble, wideToSingle } from "./extended.ts";
import { bigintReader, convertIntegers, doubleSource, integerLimits, runBigints, runDoubles, wrapBigint } from "./numbers.ts";

/** Conversions between columns of numbers. The columns are plain: neither constant nor nullable. */

export type Kind = VectorKind | WideKind;
const isFloatKind = (kind: Kind) => kind === "f32" || kind === "f64";

/** What the memory of a column is called in messages of errors. */
export function columnName(column: Column, type: DataType): string {
	if (isDecimal(type) || isDateTime64(type) || type.id === "uuid" || type.id === "ipv4" || !/^[iuf]\d+$/.test(column.kind)) return type.id;
	return kindName(column.kind as Kind);
}

/** Name of the C++ type of values, such as `uint16`. */
export function kindName(kind: Kind): string {
	return kind.replace(/^[iuf]/, (letter) => ({ i: "int", u: "uint", f: "float" })[letter]!);
}

/** 64-bit integers as `float32`, rounded only once: the bits that a double has no room for become its lowest bit. */
function wordsToSingles(words: Int32Array, signed: boolean, rows: number): Float32Array {
	const result = new Float32Array(rows);
	for (let row = 0; row < rows; row++) {
		const low = words[2 * row]! >>> 0;
		const high = signed ? words[2 * row + 1]! : words[2 * row + 1]! >>> 0;
		const value = high * 4294967296 + low;
		if (value < 9007199254740992 && value > -9007199254740992) result[row] = value;
		else result[row] = high * 4294967296 + (((low & ~0x7ff) | ((low & 0x7ff) !== 0 ? 0x800 : 0)) >>> 0);
	}
	return result;
}

function toFloats(column: ColumnVector | ColumnWide, kind: "f32" | "f64", rows: number): Column {
	const single = kind === "f32";
	if (column instanceof ColumnWide) {
		const read = bigintReader(column);
		const convert = single ? wideToSingle : wideToDouble;
		const data = allocateVector(kind, rows) as Float64Array;
		for (let row = 0; row < rows; row++) data[row] = convert(read(row));
		return new ColumnVector(kind, data);
	}
	if (column.kind === kind) return column;
	const wide = column.kind === "i64" || column.kind === "u64";
	if (single && wide) return new ColumnVector(kind, wordsToSingles(column.words, column.kind === "i64", rows));
	if (!wide) return new ColumnVector(kind, (single ? Float32Array : Float64Array).from(column.data as NumberArray));
	const data = new Float64Array(rows);
	const read = doubleSource(column);
	for (let start = 0; start < rows; start += 4096) data.set(read(start, Math.min(4096, rows - start)).subarray(0, rows - start), start);
	return new ColumnVector(kind, data);
}

/** Whole numbers in the way of the processor: what does not fit gives the lowest number. */
function floatsToInt32(source: Float64Array | Float32Array, out: Int32Array): void {
	for (let row = 0; row < out.length; row++) {
		const value = Math.trunc(source[row]!);
		out[row] = value >= -2147483648 && value <= 2147483647 ? value : -2147483648;
	}
}

function floatsToWords(source: Float64Array | Float32Array, words: Int32Array, unsigned: boolean): void {
	for (let row = 0; row < source.length; row++) {
		const value = Math.trunc(source[row]!);
		const fits = value >= -(2 ** 63) && value < (unsigned ? 2 ** 64 : 2 ** 63);
		words[2 * row] = fits ? value : 0;
		words[2 * row + 1] = fits ? Math.floor(value / 4294967296) : -2147483648;
	}
}

function checkFinite(source: Float64Array | Float32Array): void {
	for (let row = 0; row < source.length; row++) {
		const value = source[row]!;
		if (value - value !== 0) throw new DbError("CANNOT_CONVERT_TYPE", "Unexpected inf or nan to integer conversion");
	}
}

function floatsToIntegers(column: ColumnVector, kind: Kind, rows: number): Column {
	const data = column.data as Float64Array | Float32Array;
	checkFinite(data);
	if (!isVectorKind(kind)) {
		const single = column.kind === "f32";
		return runBigints((row) => floatToWide(data[row]!, single), kind, rows);
	}
	if (vectorWidth[kind] === 8) {
		const result = new ColumnVector(kind, allocateVector(kind, rows));
		floatsToWords(data, result.words, kind === "u64");
		return result;
	}
	if (kind === "u32") {
		const words = new BigInt64Array(rows);
		floatsToWords(data, new Int32Array(words.buffer), false);
		return convertIntegers(new ColumnVector("i64", words), kind);
	}
	const whole = new Int32Array(rows);
	floatsToInt32(data, whole);
	return convertIntegers(new ColumnVector("i32", whole), kind);
}

/** Changes numbers the way C++ does. */
export function convertNumbers(column: Column, kind: Kind, rows: number): Column {
	const source = column as ColumnVector | ColumnWide;
	if (source.kind === kind) return column;
	if (kind === "f32" || kind === "f64") return toFloats(source, kind, rows);
	return isFloatKind(source.kind) ? floatsToIntegers(source as ColumnVector, kind, rows) : convertIntegers(column, kind);
}

/** 1 for each value that is not zero. */
export function toBools(column: Column, rows: number): Column {
	const data = new Uint8Array(rows);
	if (column instanceof ColumnWide) {
		const { data: words, words: width } = column;
		for (let i = 0; i < words.length; i++) if (words[i] !== 0n) data[Math.floor(i / width)] = 1;
	} else {
		const vector = column as ColumnVector;
		if (vector.data instanceof BigInt64Array || vector.data instanceof BigUint64Array) {
			const { words } = vector;
			for (let row = 0; row < rows; row++) data[row] = (words[2 * row]! | words[2 * row + 1]!) !== 0 ? 1 : 0;
		} else {
			const values = vector.data as NumberArray;
			for (let row = 0; row < rows; row++) data[row] = values[row] !== 0 ? 1 : 0;
		}
	}
	return new ColumnVector("u8", data);
}

/** Tells whether a number is the same in another type. */
function exactTest(from: Kind, to: Kind): (value: number | bigint) => boolean {
	if (isFloatKind(to)) {
		const round = to === "f32" ? Math.fround : (value: number) => value;
		if (!isFloatKind(from)) {
			return (value) => {
				const result = round(Number(value));
				return Number.isFinite(result) && BigInt(result) === BigInt(value);
			};
		}
		return (value) => Number.isNaN(value) || round(value as number) === value;
	}
	const [lowest, most] = integerLimits(to);
	if (!isFloatKind(from)) {
		// Proton finds negative numbers of 256 and 128 bits different.
		const least = from === "i256" && to === "i128" ? 0n : lowest;
		return (value) => value >= least && value <= most;
	}
	const isSingle = from === "f32";
	return (value) => {
		if (!Number.isInteger(value) || value < lowest || value > most) return false;
		// Large numbers can come out as something else.
		return isVectorKind(to) || wrapBigint(floatToWide(value as number, isSingle), to) === BigInt(value);
	};
}

/** 1 for rows that `isGood` is false for; undefined if there are none. */
function badRows(column: Column, rows: number, isGood: (value: number | bigint) => boolean): Uint8Array | undefined {
	let bad: Uint8Array | undefined;
	for (let row = 0; row < rows; row++) {
		if (isGood(column.get(row) as number | bigint)) continue;
		bad ??= new Uint8Array(rows);
		bad[row] = 1;
	}
	return bad;
}

/** The column with the default value in the marked rows. */
export function clearRows(column: Column, marked: Uint8Array | undefined): Column {
	if (!marked) return column;
	const rows = new Int32Array(marked.length);
	for (let row = 0; row < rows.length; row++) rows[row] = marked[row] === 0 ? row : -1;
	return column.gather(rows);
}

/** Converts numbers and makes sure that they stay the same. Others give null if `orNull`, and else an error. */
export function convertNumbersExactly(
	column: Column,
	type: DataType,
	to: DataType & { kind: Kind },
	rows: number,
	orNull: boolean,
): Column {
	const from = column.kind as Kind;
	if (isFloatKind(from) && !isFloatKind(to.kind) && !orNull) checkFinite((column as ColumnVector).data as Float64Array);
	const bad = badRows(column, rows, exactTest(from, to.kind));
	if (bad && !orNull) {
		throw new DbError("CANNOT_CONVERT_TYPE", `Value in column ${columnName(column, type)} cannot be safely converted into type ${to.name}`);
	}
	const values = convertNumbers(clearRows(column, bad), to.kind, rows);
	return orNull ? new ColumnNullable(values, bad ?? new Uint8Array(rows)) : values;
}

/** Types whose values are integers that are some digits too large. */
export type ScaledType = DecimalType | DateTime64Type;
export const isScaled = (type: DataType): type is ScaledType => isDecimal(type) || isDateTime64(type);

/** What comes out of a conversion that can fail: the value, or `undefined`. */
type Step = (row: number) => bigint | undefined;

function overflow(type: ScaledType, more = ""): DbError {
	return new DbError("DECIMAL_OVERFLOW", `${isDateTime64(type) ? "datetime64" : "decimal"} convert overflow${more}`);
}

/** Runs a conversion into integers that can fail; failed rows are null if `orNull`, and else an error. */
function runChecked(step: Step, kind: Kind, rows: number, orNull: boolean, error: () => DbError): Column {
	const nulls = new Uint8Array(orNull ? rows : 0);
	const values = runBigints(
		(row) => {
			const value = step(row);
			if (value !== undefined) return value;
			if (!orNull) throw error();
			nulls[row] = 1;
			return 0n;
		},
		kind,
		rows,
	);
	return orNull ? new ColumnNullable(values, nulls) : values;
}

/** The smallest value that fits. From 256 to 128 bits Proton never finds negative numbers too small. */
function leastOf(kind: Kind, from: Kind): bigint {
	return integerLimits(from === "i256" && kind === "i128" ? "i256" : kind)[0];
}

/**
 * Numbers without a fraction, with `scale` digits behind the point, into a type with another scale. Computes in `from` or in the type of
 * the result, whichever is wider.
 */
function rescale(column: Column, from: Kind, scale: number, to: ScaledType, rows: number, orNull: boolean): Column {
	const read = bigintReader(column);
	const digits = to.scale - scale;
	const factor = 10n ** BigInt(Math.abs(digits));
	if (digits >= 0 && !orNull && isVectorKind(from) && isVectorKind(to.kind)) {
		const quick = multiplyQuickly(column, Number(factor), to.kind, rows);
		if (quick) return quick;
	}
	const narrows = vectorWidth[from] > vectorWidth[to.kind];
	const wider = narrows ? from : to.kind;
	const isChecked = vectorWidth[wider] <= 8;
	const [low, high] = integerLimits(wider);
	const least = leastOf(to.kind, from);
	const [, most] = integerLimits(to.kind);
	const step: Step = (row) => {
		let value = read(row);
		if (digits > 0) {
			value *= factor;
			// Products of 128 bits and more lose what is too much.
			if (value < low || value > high) {
				if (isChecked) return undefined;
				value = wrapBigint(value, wider);
			}
		} else value /= factor;
		return narrows && (value < least || value > most) ? undefined : wrapBigint(value, to.kind);
	};
	return runChecked(step, to.kind, rows, orNull, () => overflow(to));
}

/** Multiplies in doubles if all results are so small that this is exact. */
function multiplyQuickly(column: Column, factor: number, kind: VectorKind, rows: number): Column | undefined {
	const limit = Math.min(kind === "i32" ? 0x7fffffff : Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER) / factor;
	const read = doubleSource(column);
	for (let start = 0; start < rows; start += 4096) {
		const count = Math.min(4096, rows - start);
		if (largest(read(start, count), count) > limit) return undefined;
	}
	return runDoubles(multiplyDoubles, column, types.float64.constant(factor, rows), kind, rows);
}

function largest(values: Float64Array, count: number): number {
	let most = 0;
	for (let i = 0; i < count; i++) {
		const value = values[i]!;
		if (value > most) most = value;
		else if (-value > most) most = -value;
	}
	return most;
}

/** Numbers into decimals or `datetime64`. */
export function toScaled(column: Column, from: DataType, to: ScaledType, rows: number, orNull = false): Column {
	if (isScaled(from)) return rescale(column, from.kind, from.scale, to, rows, orNull);
	const kind = column.kind as Kind;
	if (!isFloatKind(kind)) {
		// Integers go through a signed type.
		const source = kind === "u256" ? convertIntegers(column, "i256") : column;
		return rescale(source, vectorWidth[kind] > 8 ? "i256" : kind === "u64" ? "i128" : "i64", 0, to, rows, orNull);
	}
	const single = kind === "f32";
	const convert = single ? wideToSingle : wideToDouble;
	const round = single ? Math.fround : (value: number) => value;
	const factor = convert(10n ** BigInt(to.scale));
	const [low, high] = integerLimits(to.kind);
	const least = convert(low);
	const most = convert(high);
	const { data } = column as ColumnVector;
	let finite = true;
	const step: Step = (row) => {
		const value = data[row] as number;
		finite = Number.isFinite(value);
		const scaled = round(value * factor);
		if (!finite || scaled <= least || scaled >= most) return undefined;
		return isVectorKind(to.kind) ? BigInt(Math.trunc(scaled)) : floatToWide(scaled, single);
	};
	return runChecked(step, to.kind, rows, orNull, () =>
		overflow(to, finite ? ". float is out of decimal range" : ". Cannot convert infinity or NaN to decimal"),
	);
}

/** Decimals or `datetime64` into plain numbers. */
export function fromScaled(column: Column, from: ScaledType, kind: Kind, rows: number, orNull = false): Column {
	const divisor = 10n ** BigInt(from.scale);
	const read = bigintReader(column);
	if (kind === "f32" || kind === "f64") {
		const single = kind === "f32";
		const values = (toFloats(column as ColumnVector, kind, rows) as ColumnVector).data as Float64Array;
		const by = single ? wideToSingle(divisor) : wideToDouble(divisor);
		const data = allocateVector(kind, rows) as Float64Array;
		for (let row = 0; row < rows; row++) data[row] = values[row]! / by;
		const result = new ColumnVector(kind, data);
		return orNull ? new ColumnNullable(result, new Uint8Array(rows)) : result;
	}
	const least = leastOf(kind, from.kind);
	const [, most] = integerLimits(kind);
	const checksRange = vectorWidth[kind] < vectorWidth[from.kind];
	const values = runBigints(
		(row) => {
			const whole = read(row) / divisor;
			if ((checksRange && whole > most) || whole < least) {
				if (!orNull) throw new DbError("DECIMAL_OVERFLOW", "Convert overflow");
				return 0n;
			}
			return wrapBigint(whole, kind);
		},
		kind,
		rows,
	);
	return orNull ? new ColumnNullable(values, new Uint8Array(rows)) : values;
}
