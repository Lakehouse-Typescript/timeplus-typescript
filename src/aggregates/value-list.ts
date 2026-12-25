/** Growing lists of numbers, as functions keep them that need the values of a group again. */
import {
	allocateVector,
	type Column,
	type ColumnVector,
	type VectorArray,
	type VectorKind,
	vectorWidth,
	type WideKind,
} from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { type DataType, type IntegerType, types } from "../types/index.ts";
import { wideToNumber } from "./numbers.ts";

export type NumberKind = VectorKind | WideKind;
/** Numbers of one kind: as `number` with up to 32 bits and for floats, else as `bigint`. */
export type NumberValue = number | bigint;

export function numberKindOf(type: DataType): NumberKind {
	return (type as IntegerType).kind as NumberKind;
}

const isWide = (kind: NumberKind): kind is WideKind => kind.length === 4;

/** Reads the values of a column of numbers. */
export function numberValues(column: Column, kind: NumberKind): (row: number) => NumberValue {
	if (isWide(kind)) return (row) => column.get(row) as bigint;
	const { data } = column as ColumnVector;
	return (row) => data[row]!;
}

export const isFloatKind = (kind: NumberKind): boolean => kind === "f32" || kind === "f64";

/** The zero of a kind of numbers. */
export function zeroOf(kind: NumberKind): NumberValue {
	return isWide(kind) || kind === "u64" || kind === "i64" ? 0n : 0;
}

/** Gives the function that cuts results of calculations down to a kind of numbers, as C++ does. */
export function wrapperOf(kind: NumberKind): (value: NumberValue) => NumberValue {
	switch (kind) {
		case "f64":
			return (value) => value;
		case "f32":
			return (value) => Math.fround(value as number);
		case "u32":
			return (value) => (value as number) >>> 0;
		case "u8":
		case "u16":
		case "i8":
		case "i16":
		case "i32": {
			const shift = 32 - 8 * vectorWidth[kind];
			if (kind.startsWith("u")) return (value) => ((value as number) << shift) >>> shift;
			return (value) => ((value as number) << shift) >> shift;
		}
		default: {
			const bits = 8 * vectorWidth[kind];
			if (kind.startsWith("u")) return (value) => BigInt.asUintN(bits, value as bigint);
			return (value) => BigInt.asIntN(bits, value as bigint);
		}
	}
}

const typesByKind = {
	u8: types.uint8,
	u16: types.uint16,
	u32: types.uint32,
	u64: types.uint64,
	u128: types.uint128,
	u256: types.uint256,
	i8: types.int8,
	i16: types.int16,
	i32: types.int32,
	i64: types.int64,
	i128: types.int128,
	i256: types.int256,
	f32: types.float32,
	f64: types.float64,
} as const;

/** The plain type of numbers of a kind. */
export const typeOfKind = (kind: NumberKind): DataType => typesByKind[kind];

export function toFloat(value: NumberValue): number {
	return typeof value === "number" ? value : wideToNumber(value);
}

/** The bytes of numbers with more than 64 bits. */
function writeWide(value: bigint, width: number, output: ByteWriter): void {
	for (let i = 0; i < width; i += 8) output.u64(BigInt.asUintN(64, value >> BigInt(8 * i)));
}

function readWide(input: ByteReader, width: number, signed: boolean): bigint {
	let value = 0n;
	for (let i = 0; i < width; i += 8) value |= input.u64() << BigInt(8 * i);
	return signed ? BigInt.asIntN(8 * width, value) : value;
}

type Store = VectorArray | bigint[];

export class NumberList {
	readonly kind: NumberKind;
	#data: Store;
	size = 0;

	constructor(kind: NumberKind, capacity = 4) {
		this.kind = kind;
		this.#data = isWide(kind) ? [] : allocateVector(kind, capacity);
	}

	#reserve(size: number): void {
		const data = this.#data;
		if (Array.isArray(data) || size <= data.length) return;
		const next = allocateVector(this.kind as VectorKind, Math.max(size, data.length * 2));
		(next as Float64Array).set(data as Float64Array);
		this.#data = next;
	}

	push(value: NumberValue): void {
		const { size } = this;
		if (size === this.#data.length) this.#reserve(size + 1);
		(this.#data as Float64Array)[size] = value as number;
		this.size = size + 1;
	}

	/** Adds rows `[start, end)` of a column but no nan. */
	pushRows(column: Column, start: number, end: number): void {
		if (Array.isArray(this.#data)) {
			for (let row = start; row < end; row++) this.push(column.get(row) as bigint);
			return;
		}
		this.#reserve(this.size + end - start);
		const { data } = column as ColumnVector;
		const own = this.#data as Float64Array;
		if (!isFloatKind(this.kind)) {
			own.set((data as Float64Array).subarray(start, end), this.size);
			this.size += end - start;
			return;
		}
		let { size } = this;
		for (let row = start; row < end; row++) {
			const value = data[row] as number;
			own[size] = value;
			if (!Number.isNaN(value)) size++;
		}
		this.size = size;
	}

	pushAll(other: NumberList): void {
		const data = other.#data;
		const { size } = other;
		if (Array.isArray(data)) {
			for (let i = 0; i < size; i++) this.push(data[i]!);
			return;
		}
		this.#reserve(this.size + size);
		(this.#data as Float64Array).set((data as Float64Array).subarray(0, size), this.size);
		this.size += size;
	}

	get(index: number): NumberValue {
		return this.#data[index]!;
	}

	set(index: number, value: NumberValue): void {
		(this.#data as Float64Array)[index] = value as number;
	}

	truncate(size: number): void {
		this.size = size;
		if (Array.isArray(this.#data)) this.#data.length = size;
	}

	sort(): void {
		const data = this.#data;
		if (Array.isArray(data)) data.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		else data.subarray(0, this.size).sort();
	}

	/** `::nth_element`: puts the value there that would be there if places from `start` on were sorted, with no greater ones before it. */
	select(start: number, nth: number): void {
		if (nth < this.size) selectPlace(this.#data as Float64Array, start, 0, this.size - start - 1, nth - start);
	}

	/** The least value from a place on. */
	leastFrom(start: number): NumberValue {
		const data = this.#data;
		let least = data[start]!;
		for (let i = start + 1; i < this.size; i++) if (data[i]! < least) least = data[i]!;
		return least;
	}

	clone(): NumberList {
		const copy = new NumberList(this.kind, 0);
		copy.#data = Array.isArray(this.#data) ? this.#data.slice() : this.#data.slice(0, Math.max(this.size, 1));
		copy.size = this.size;
		return copy;
	}

	/** Writes the values one after the other, without their number. */
	write(output: ByteWriter): void {
		const data = this.#data;
		if (Array.isArray(data)) for (const value of data) writeWide(value, vectorWidth[this.kind], output);
		else output.append(new Uint8Array(data.buffer, data.byteOffset, this.size * data.BYTES_PER_ELEMENT));
	}

	/** Reads values that {@link write} has written into an empty list. */
	read(input: ByteReader, size: number): this {
		const width = vectorWidth[this.kind];
		input.need(size * width);
		if (isWide(this.kind)) for (let i = 0; i < size; i++) this.push(readWide(input, width, this.kind.startsWith("i")));
		else {
			this.#data = allocateVector(this.kind, Math.max(size, 1));
			new Uint8Array(this.#data.buffer).set(input.take(size * width));
			this.size = size;
		}
		return this;
	}

	/** Reads one more value. */
	readNext(input: ByteReader): void {
		this.push(readNumber(this.kind, input));
	}

	/** Writes one of the values. */
	writeAt(index: number, output: ByteWriter): void {
		writeNumber(this.kind, this.get(index), output);
	}
}

export function writeNumber(kind: NumberKind, value: NumberValue, output: ByteWriter): void {
	switch (kind) {
		case "u8":
		case "i8":
			output.u8((value as number) & 255);
			return;
		case "u16":
		case "i16":
			output.u16((value as number) & 65535);
			return;
		case "u32":
		case "i32":
			output.i32((value as number) | 0);
			return;
		case "f32":
			output.f32(value as number);
			return;
		case "f64":
			output.f64(value as number);
			return;
		case "u64":
		case "i64":
			output.u64(BigInt.asUintN(64, value as bigint));
			return;
		default:
			writeWide(value as bigint, vectorWidth[kind], output);
	}
}

export function readNumber(kind: NumberKind, input: ByteReader): NumberValue {
	switch (kind) {
		case "u8":
			return input.u8();
		case "i8":
			return (input.u8() << 24) >> 24;
		case "u16":
			return input.u16();
		case "i16":
			return (input.u16() << 16) >> 16;
		case "u32":
			return input.u32();
		case "i32":
			return input.i32();
		case "f32":
			return input.f32();
		case "f64":
			return input.f64();
		case "u64":
			return input.u64();
		case "i64":
			return BigInt.asIntN(64, input.u64());
		default:
			return readWide(input, vectorWidth[kind], kind.startsWith("i"));
	}
}

function swap(data: Float64Array, a: number, b: number): void {
	const value = data[a]!;
	data[a] = data[b]!;
	data[b] = value;
}

/** Selection by Floyd and Rivest with the very swaps of Proton. Places are counted from `base`. */
function selectPlace(data: Float64Array, base: number, left: number, right: number, k: number): void {
	while (right > left) {
		if (right - left > 600) {
			const n = right - left + 1;
			const i = k - left + 1;
			const z = Math.log(n);
			const s = 0.5 * Math.exp((2 * z) / 3);
			let sd = 0.5 * Math.sqrt((z * s * (n - s)) / n);
			if (i < n / 2) sd *= -1;
			const newLeft = Math.max(left, Math.trunc(k - (i * s) / n + sd));
			const newRight = Math.min(right, Math.trunc(k + ((n - i) * s) / n + sd));
			selectPlace(data, base, newLeft, newRight, k);
		}
		let i = left;
		let j = right;
		swap(data, base + left, base + k);
		const swapped = data[base + left]! < data[base + right]!;
		if (swapped) swap(data, base + left, base + right);
		const pivot = data[base + (swapped ? right : left)]!;
		while (i < j) {
			swap(data, base + i, base + j);
			i++;
			j--;
			while (data[base + i]! < pivot) i++;
			while (pivot < data[base + j]!) j--;
		}
		if (swapped) swap(data, base + left, base + j);
		else {
			j++;
			swap(data, base + right, base + j);
		}
		if (j <= k) left = j + 1;
		if (k <= j) right = j - 1;
	}
}
