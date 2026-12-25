import { type Column, ColumnFixedString, ColumnString, ColumnVector, ColumnWide } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, FloatType, IntegerType, isStringOrFixedString, types } from "../../types/index.ts";
import { dataOf } from "../core/define.ts";
import { type Argument, type FunctionDefinition, illegalType } from "../function.ts";

/** Texts of all rows in one piece of memory: row `i` is `chars[offsets[i * step], offsets[i * step + 1])`. A constant has step 0. */
export interface Texts {
	readonly chars: Uint8Array;
	readonly offsets: Uint32Array;
	readonly step: 0 | 1;
}

/** The texts of a column of strings of any kind. */
export function textsOf(column: Column): Texts {
	const step = column.isConst ? 0 : 1;
	const data = dataOf(column);
	if (data instanceof ColumnString) return { chars: data.chars, offsets: data.offsets, step };
	const { chars, width, size } = data as ColumnFixedString;
	const offsets = new Uint32Array(size + 1);
	for (let row = 0; row <= size; row++) offsets[row] = row * width;
	return { chars, offsets, step };
}

/** The bytes of a constant text. */
export function constantBytes(argument: Argument): Uint8Array {
	const { chars, offsets } = textsOf(argument.column);
	return chars.subarray(offsets[0], offsets[1]);
}

/**
 * True if the argument is a constant next to arguments that are not. Calls with constants only run on plain columns of one row in Proton,
 * and some functions treat those a little differently.
 */
export function isFixed(args: readonly Argument[], position: number): boolean {
	return args[position]!.column.isConst && !args.every(({ column }) => column.isConst);
}

/** Copies bytes; quicker than `set` for the short texts that are usual. */
export function copyBytes(source: Uint8Array, start: number, end: number, target: Uint8Array, at: number): void {
	if (end - start > 48) target.set(source.subarray(start, end), at);
	else for (let i = start; i < end; i++) target[at++] = source[i]!;
}

/** Builds a column of texts that are put together from pieces. */
export class TextWriter {
	chars: Uint8Array;
	length = 0;
	/** The same memory as `chars`. */
	#view: DataView;
	readonly #offsets: Uint32Array;
	#row = 0;

	/** `bytes` is a guess. */
	constructor(rows: number, bytes: number) {
		this.chars = new Uint8Array(Math.max(bytes, 32));
		this.#view = new DataView(this.chars.buffer);
		this.#offsets = new Uint32Array(rows + 1);
	}

	/** Makes room for `bytes` more. Those who write to `chars` then add to `length` themselves. */
	reserve(bytes: number): void {
		if (this.length + bytes <= this.chars.length) return;
		const grown = new Uint8Array(Math.max(this.length + bytes, this.chars.length * 2));
		grown.set(this.chars.subarray(0, this.length));
		this.chars = grown;
		this.#view = new DataView(grown.buffer);
	}

	add(source: Uint8Array, start = 0, end: number = source.length): void {
		this.reserve(end - start);
		copyBytes(source, start, end, this.chars, this.length);
		this.length += end - start;
	}

	/** Does the same as {@link add} in less time, for many short texts out of the same bytes. */
	addFrom(source: DataView, start: number, end: number): void {
		this.reserve(end - start);
		const target = this.#view;
		let from = start;
		let to = this.length;
		for (; from + 4 <= end; from += 4, to += 4) target.setInt32(to, source.getInt32(from));
		for (; from < end; from++) this.chars[to++] = source.getUint8(from);
		this.length = to;
	}

	addByte(byte: number): void {
		if (this.length === this.chars.length) this.reserve(1);
		this.chars[this.length++] = byte;
	}

	endRow(): void {
		this.#offsets[++this.#row] = this.length;
	}

	finish(): ColumnString {
		return new ColumnString(this.#offsets, this.chars.subarray(0, this.length));
	}
}

/** Numbers for all rows; a constant has step 0. */
export interface Numbers {
	readonly data: ArrayLike<number>;
	readonly step: 0 | 1;
}

/** Numbers as Proton reads them for lengths and places: whole ones of 64 bits, with or without a sign. */
export function wholeNumbers(column: Column, signed: boolean): Numbers {
	const step = column.isConst ? 0 : 1;
	const data = dataOf(column);
	if (data instanceof ColumnWide) {
		const values = Float64Array.from({ length: data.size }, (_, row) => Number(BigInt.asUintN(64, data.get(row) as bigint)));
		return { data: values, step };
	}
	const vector = data as ColumnVector;
	if (vector.kind === "f32" || vector.kind === "f64") return { data: Float64Array.from(vector.data as Float64Array, Math.trunc), step };
	if (vector.kind !== "u64" && vector.kind !== "i64") return { data: vector.data as Int32Array, step };
	const { words } = vector;
	const values = new Float64Array(vector.size);
	for (let i = 0; i < values.length; i++) {
		const high = words[2 * i + 1]!;
		values[i] = (signed ? high : high >>> 0) * 4294967296 + (words[2 * i]! >>> 0);
	}
	return { data: values, step };
}

/** Numbers of up to 64 bits, bool and floats included. */
export const isNativeNumber = (type: DataType): boolean =>
	type.id === "bool" || type instanceof FloatType || (type instanceof IntegerType && type.bits <= 64);
export const isNativeInteger = (type: DataType): boolean => type.id === "bool" || (type instanceof IntegerType && type.bits <= 64);
export const isUnsigned = (type: DataType): boolean => type.id === "bool" || (type instanceof IntegerType && !type.signed);

/** A column of uint64 made of numbers below 2^53. */
export function toUint64(numbers: Float64Array | Uint32Array): ColumnVector {
	const words = new Uint32Array(numbers.length * 2);
	for (let i = 0; i < numbers.length; i++) {
		const value = numbers[i]!;
		words[2 * i] = value;
		words[2 * i + 1] = value / 4294967296;
	}
	return new ColumnVector("u64", new BigUint64Array(words.buffer));
}

/** The error for a wrong number of arguments, in the words that most functions have for it. */
export function wrongCount(name: string, passed: number, should: string): DbError {
	return new DbError(
		"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
		`Number of arguments for function ${name} doesn't match: passed ${passed}, should be ${should}`,
	);
}

/** Writes a changed text to `target`, from `at` on. */
type Change = (chars: Uint8Array, start: number, end: number, target: Uint8Array, at: number) => void;

/** Changes texts into others of the same length. `change` may get many rows at once if `byBytes`, because every byte stands for itself. */
export function changeTexts(column: Column, change: Change, byBytes = false): Column {
	const data = dataOf(column);
	if (data instanceof ColumnFixedString) {
		const { chars, width } = data;
		const target = new Uint8Array(chars.length);
		if (byBytes) change(chars, 0, chars.length, target, 0);
		else for (let at = 0; at < chars.length; at += width) change(chars, at, at + width, target, at);
		return new ColumnFixedString(width, target);
	}
	const { chars, offsets, size } = data as ColumnString;
	const base = offsets[0]!;
	const target = new Uint8Array(offsets[size]! - base);
	if (byBytes) change(chars, base, offsets[size]!, target, 0);
	else for (let row = 0; row < size; row++) change(chars, offsets[row]!, offsets[row + 1]!, target, offsets[row]! - base);
	return new ColumnString(base === 0 ? offsets : offsets.map((offset) => offset - base), target);
}

/** A function of one text that gives a text of the same type. */
export function textToText(
	name: string,
	execute: (column: Column) => Column,
	more: Partial<FunctionDefinition> & { readonly onFixedString?: () => never } = {},
): FunctionDefinition {
	const { onFixedString, ...rest } = more;
	return {
		name,
		arity: 1,
		dynamicResult: types.string,
		returnType([arg]) {
			if (!isStringOrFixedString(arg!.type)) illegalType({ name }, arg!.type);
			return arg!.type;
		},
		execute([arg]) {
			if (onFixedString && dataOf(arg!.column) instanceof ColumnFixedString) onFixedString();
			return execute(arg!.column);
		},
		...rest,
	};
}
