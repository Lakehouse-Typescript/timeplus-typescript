import {
	allocateVector,
	type Column,
	ColumnConst,
	ColumnVector,
	ColumnWide,
	isVectorKind,
	type NumberArray,
	readWide,
	type VectorKind,
	vectorWidth,
	type WideKind,
	writeWide,
} from "../../columns/index.ts";
import { type DataType, type TypeId, types } from "../../types/index.ts";
import { wideToDouble } from "./extended.ts";

/** What decides the type of the result of arithmetic. */
export interface NumberShape {
	readonly signed: boolean;
	readonly float: boolean;
	readonly bytes: number;
	readonly kind: VectorKind | WideKind;
}

function shape(kind: VectorKind | WideKind): NumberShape {
	return { kind, signed: !kind.startsWith("u"), float: kind.startsWith("f"), bytes: vectorWidth[kind] };
}

const shapes: Partial<Record<TypeId, NumberShape>> = {
	bool: shape("u8"),
	uint8: shape("u8"),
	uint16: shape("u16"),
	uint32: shape("u32"),
	uint64: shape("u64"),
	uint128: shape("u128"),
	uint256: shape("u256"),
	int8: shape("i8"),
	int16: shape("i16"),
	int32: shape("i32"),
	int64: shape("i64"),
	int128: shape("i128"),
	int256: shape("i256"),
	float32: shape("f32"),
	float64: shape("f64"),
};

/** The shape of a type of numbers; `undefined` for all others, decimals included. */
export function numberShape(type: DataType): NumberShape | undefined {
	return shapes[type.id];
}

/** The type of numbers with a shape, if there is one. Floats of less than 4 bytes become `float32`. */
export function typeOfShape(signed: boolean, float: boolean, bytes: number): DataType | undefined {
	if (float) return bytes <= 4 ? types.float32 : bytes === 8 ? types.float64 : undefined;
	return (types as Record<string, DataType>)[`${signed ? "int" : "uint"}${bytes * 8}`];
}

/** Rows that go through a loop at once. Operands are brought into one form first, so that each loop sees one kind of array. */
export const chunkSize = 4096;

/** Gives rows `[start, start + count)` as doubles. The array is only good until the next call. */
export type DoubleSource = (start: number, count: number) => Float64Array;
/** The same for 64-bit integers; unsigned ones keep their bits. */
export type BigSource = (start: number, count: number) => BigInt64Array;

function wordsToDoubles(words: Int32Array, start: number, count: number, out: Float64Array): void {
	for (let i = 0; i < count; i++) {
		const at = 2 * (start + i);
		out[i] = words[at + 1]! * 4294967296 + (words[at]! >>> 0);
	}
}

function unsignedWordsToDoubles(words: Int32Array, start: number, count: number, out: Float64Array): void {
	for (let i = 0; i < count; i++) {
		const at = 2 * (start + i);
		out[i] = (words[at + 1]! >>> 0) * 4294967296 + (words[at]! >>> 0);
	}
}

/** Reads a column of numbers, constant or not, as doubles. 64-bit integers are rounded. */
export function doubleSource(column: Column): DoubleSource {
	const scratch = new Float64Array(chunkSize);
	if (column instanceof ColumnConst) {
		scratch.fill(column.data instanceof ColumnWide ? wideToDouble(column.value as bigint) : Number(column.value));
		return () => scratch;
	}
	if (column instanceof ColumnWide) {
		return (start, count) => {
			for (let i = 0; i < count; i++) scratch[i] = wideToDouble(column.get(start + i) as bigint);
			return scratch;
		};
	}
	const { kind, data } = column as ColumnVector;
	if (data instanceof Float64Array) return (start, count) => data.subarray(start, start + count);
	if (kind === "i64" || kind === "u64") {
		const { words } = column as ColumnVector;
		const convert = kind === "i64" ? wordsToDoubles : unsignedWordsToDoubles;
		return (start, count) => {
			convert(words, start, count, scratch);
			return scratch;
		};
	}
	return (start, count) => {
		scratch.set((data as NumberArray).subarray(start, start + count));
		return scratch;
	};
}

function widen(source: Int32Array, words: Int32Array, count: number): void {
	for (let i = 0; i < count; i++) {
		const value = source[i]!;
		words[2 * i] = value;
		words[2 * i + 1] = value >> 31;
	}
}

function widenUnsigned(source: Int32Array, words: Int32Array, count: number): void {
	for (let i = 0; i < count; i++) {
		words[2 * i] = source[i]!;
		words[2 * i + 1] = 0;
	}
}

/** Reads a column of integers of up to 64 bits, constant or not. */
export function bigSource(column: Column): BigSource {
	if (column instanceof ColumnConst) {
		const scratch = new BigInt64Array(chunkSize).fill(BigInt.asIntN(64, BigInt(column.value as number | bigint)));
		return () => scratch;
	}
	const { kind, data } = column as ColumnVector;
	if (kind === "i64" || kind === "u64") {
		const view = new BigInt64Array(data.buffer, data.byteOffset, data.length);
		return (start, count) => view.subarray(start, start + count);
	}
	const scratch = new BigInt64Array(chunkSize);
	const words = new Int32Array(scratch.buffer);
	const narrow = new Int32Array(chunkSize);
	const convert = kind === "u32" ? widenUnsigned : widen;
	return (start, count) => {
		narrow.set((data as NumberArray).subarray(start, start + count));
		convert(narrow, words, count);
		return scratch;
	};
}

export type DoubleLoop = (a: Float64Array, b: Float64Array, out: Float64Array, count: number) => void;
export type BigLoop = (a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number) => void;

function splitDoubles(source: Float64Array, words: Int32Array, start: number, count: number): void {
	for (let i = 0; i < count; i++) {
		const value = source[i]!;
		words[2 * (start + i)] = value;
		words[2 * (start + i) + 1] = Math.floor(value / 4294967296);
	}
}

/** Runs a loop over doubles. Results that are integers keep their low bits. */
export function runDoubles(loop: DoubleLoop, a: Column, b: Column, kind: VectorKind, rows: number): ColumnVector {
	const result = allocateVector(kind, rows);
	const left = doubleSource(a);
	const right = doubleSource(b);
	if (result instanceof Float64Array) {
		for (let start = 0; start < rows; start += chunkSize) {
			const count = Math.min(chunkSize, rows - start);
			loop(left(start, count), right(start, count), result.subarray(start, start + count), count);
		}
		return new ColumnVector(kind, result);
	}
	const column = new ColumnVector(kind, result);
	const scratch = new Float64Array(chunkSize);
	const words = kind === "i64" || kind === "u64" ? column.words : undefined;
	for (let start = 0; start < rows; start += chunkSize) {
		const count = Math.min(chunkSize, rows - start);
		loop(left(start, count), right(start, count), scratch, count);
		if (words) splitDoubles(scratch, words, start, count);
		else (result as NumberArray).set(count === chunkSize ? scratch : scratch.subarray(0, count), start);
	}
	return column;
}

export type IntLoop = (a: Int32Array, b: Int32Array, out: BigInt64Array, count: number) => void;

const intKinds: readonly string[] = ["i8", "i16", "i32", "u8", "u16"];
const kindOf = (column: Column) => (column instanceof ColumnConst ? column.data.kind : column.kind);

/** Whether {@link runInts} can read both columns. */
export const areInts = (a: Column, b: Column) => intKinds.includes(kindOf(a)) && intKinds.includes(kindOf(b));

function intSource(column: Column): (start: number, count: number) => Int32Array {
	if (column instanceof ColumnConst) {
		const values = new Int32Array(chunkSize).fill(Number(column.value));
		return () => values;
	}
	const { data } = column as ColumnVector;
	if (data instanceof Int32Array) return (start, count) => data.subarray(start, start + count);
	const scratch = new Int32Array(chunkSize);
	return (start, count) => {
		scratch.set((data as NumberArray).subarray(start, start + count));
		return scratch;
	};
}

/** Runs a loop that makes 64-bit integers out of smaller ones. */
export function runInts(loop: IntLoop, a: Column, b: Column, kind: "i64" | "u64", rows: number): ColumnVector {
	const result = allocateVector(kind, rows);
	const view = new BigInt64Array(result.buffer);
	const left = intSource(a);
	const right = intSource(b);
	for (let start = 0; start < rows; start += chunkSize) {
		const count = Math.min(chunkSize, rows - start);
		loop(left(start, count), right(start, count), view.subarray(start, start + count), count);
	}
	return new ColumnVector(kind, result);
}

function lowWords(source: Int32Array, out: Int32Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = source[2 * i]!;
}

/** Runs a loop over 64-bit integers. Smaller results keep their low bits. */
export function runBigs(loop: BigLoop, a: Column, b: Column, kind: VectorKind, rows: number): ColumnVector {
	const result = allocateVector(kind, rows);
	const left = bigSource(a);
	const right = bigSource(b);
	if (kind === "i64" || kind === "u64") {
		const view = new BigInt64Array(result.buffer);
		for (let start = 0; start < rows; start += chunkSize) {
			const count = Math.min(chunkSize, rows - start);
			loop(left(start, count), right(start, count), view.subarray(start, start + count), count);
		}
		return new ColumnVector(kind, result);
	}
	const scratch = new BigInt64Array(chunkSize);
	const words = new Int32Array(scratch.buffer);
	const narrow = new Int32Array(chunkSize);
	for (let start = 0; start < rows; start += chunkSize) {
		const count = Math.min(chunkSize, rows - start);
		loop(left(start, count), right(start, count), scratch, count);
		lowWords(words, narrow, count);
		(result as NumberArray).set(count === chunkSize ? narrow : narrow.subarray(0, count), start);
	}
	return new ColumnVector(kind, result);
}

/** Reads integers of any size row by row. */
export function bigintReader(column: Column): (row: number) => bigint {
	if (column instanceof ColumnConst) {
		const value = BigInt(column.value as number | bigint);
		return () => value;
	}
	if (column instanceof ColumnWide) {
		const { data, words, signed } = column;
		return (row) => readWide(data, words, row, signed);
	}
	const { data } = column as ColumnVector;
	if (data instanceof BigInt64Array || data instanceof BigUint64Array) return (row) => data[row]!;
	return (row) => BigInt(data[row]!);
}

/** Computes integers of any size row by row; results keep the low bits that fit. */
export function runBigints(f: (row: number) => bigint, kind: VectorKind | WideKind, rows: number): Column {
	if (!isVectorKind(kind)) {
		const words = vectorWidth[kind] / 8;
		const data = new BigUint64Array(rows * words);
		for (let row = 0; row < rows; row++) writeWide(data, words, row, f(row));
		return new ColumnWide(kind, data);
	}
	const data = allocateVector(kind, rows);
	if (data instanceof BigInt64Array || data instanceof BigUint64Array) for (let row = 0; row < rows; row++) data[row] = f(row);
	else for (let row = 0; row < rows; row++) data[row] = Number(BigInt.asIntN(32, f(row)));
	return new ColumnVector(kind, data);
}

const signedKinds: Partial<Record<VectorKind | WideKind, VectorKind | WideKind>> = {
	u8: "i8",
	u16: "i16",
	u32: "i32",
	u64: "i64",
	u128: "i128",
	u256: "i256",
};
const unsignedKinds = Object.fromEntries(Object.entries(signedKinds).map(([from, to]) => [to, from])) as typeof signedKinds;

export const toSignedKind = (kind: VectorKind | WideKind): VectorKind | WideKind => signedKinds[kind] ?? kind;
export const toUnsignedKind = (kind: VectorKind | WideKind): VectorKind | WideKind => unsignedKinds[kind] ?? kind;

/** Makes integers of 256 bits out of those of 128 bits, or the other way round. */
function resizeWords({ data, words, signed }: ColumnWide, newWords: number): BigUint64Array {
	const rows = data.length / words;
	const out = new BigUint64Array(rows * newWords);
	const [source, target] = [data, out].map((all) => new Int32Array(all.buffer, all.byteOffset, all.length * 2)) as [Int32Array, Int32Array];
	const step = words * 2;
	for (let row = 0, from = 0, to = 0; row < rows; row++, from += step, to += newWords * 2) {
		const top = source[from + 3]!;
		target[to] = source[from]!;
		target[to + 1] = source[from + 1]!;
		target[to + 2] = source[from + 2]!;
		target[to + 3] = top;
		if (newWords === 4 && signed && top < 0) for (let word = 4; word < 8; word++) target[to + word] = -1;
	}
	return out;
}

/** Changes the kind of integers as C++ does: what does not fit loses its high bits. Constants stay constant. */
export function convertIntegers(column: Column, kind: VectorKind | WideKind): Column {
	if (column instanceof ColumnConst) return new ColumnConst(convertIntegers(column.data, kind), column.size);
	const from = column.kind as VectorKind | WideKind;
	if (from === kind) return column;
	const rows = column.size;
	if (column instanceof ColumnWide) {
		if (vectorWidth[from] === vectorWidth[kind]) return new ColumnWide(kind as WideKind, column.data);
		if (!isVectorKind(kind)) return new ColumnWide(kind, resizeWords(column, vectorWidth[kind] / 8));
		// The low word has all bits that can matter.
		const low = new BigUint64Array(rows);
		for (let row = 0; row < rows; row++) low[row] = column.data[row * column.words]!;
		return convertIntegers(new ColumnVector("u64", low), kind);
	}
	const vector = column as ColumnVector;
	if (!isVectorKind(kind)) {
		const signed = from.startsWith("i");
		const perRow = vectorWidth[kind] / 8;
		const data = new BigUint64Array(rows * perRow);
		const wide = convertIntegers(vector, signed ? "i64" : "u64") as ColumnVector;
		const source = wide.words;
		const target = new Int32Array(data.buffer);
		const step = perRow * 2;
		for (let row = 0, at = 0; row < rows; row++, at += step) {
			const high = source[2 * row + 1]!;
			target[at] = source[2 * row]!;
			target[at + 1] = high;
			if (signed && high < 0) for (let word = at + 2; word < at + step; word++) target[word] = -1;
		}
		return new ColumnWide(kind, data);
	}
	const { data } = vector;
	if (vectorWidth[from as VectorKind] === vectorWidth[kind]) {
		const sample = allocateVector(kind, 0);
		const View = sample.constructor as new (buffer: ArrayBufferLike, offset: number, length: number) => typeof sample;
		return new ColumnVector(kind, new View(data.buffer, data.byteOffset, data.length));
	}
	const result = allocateVector(kind, rows);
	if (kind === "i64" || kind === "u64") {
		const narrow = data instanceof Int32Array ? data : Int32Array.from(data as NumberArray);
		const words = new Int32Array(result.buffer);
		if (from === "u32") widenUnsigned(narrow, words, rows);
		else widen(narrow, words, rows);
	} else if (from === "i64" || from === "u64") {
		const narrow = new Int32Array(rows);
		lowWords(vector.words, narrow, rows);
		if (kind === "i32") return new ColumnVector(kind, narrow);
		(result as NumberArray).set(narrow);
	} else (result as NumberArray).set(data as NumberArray);
	return new ColumnVector(kind, result);
}

/** The bigint with as many bits as integers of the kind have. */
export function wrapBigint(value: bigint, kind: VectorKind | WideKind): bigint {
	const bits = vectorWidth[kind] * 8;
	return kind.startsWith("u") ? BigInt.asUintN(bits, value) : BigInt.asIntN(bits, value);
}

/** Smallest and largest integer of a kind. */
export function integerLimits(kind: VectorKind | WideKind): readonly [min: bigint, max: bigint] {
	const bits = BigInt(vectorWidth[kind] * 8);
	return kind.startsWith("u") ? [0n, (1n << bits) - 1n] : [-(1n << (bits - 1n)), (1n << (bits - 1n)) - 1n];
}
