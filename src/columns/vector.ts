import { Column, type ColumnBuilder, type ColumnKind, type RowIndexes, type Value } from "./column.ts";

export type NumberArray = Uint8Array | Uint16Array | Uint32Array | Int8Array | Int16Array | Int32Array | Float32Array | Float64Array;
export type BigArray = BigUint64Array | BigInt64Array;
export type VectorArray = NumberArray | BigArray;

export type VectorKind = "u8" | "u16" | "u32" | "u64" | "i8" | "i16" | "i32" | "i64" | "f32" | "f64";
export type WideKind = "u128" | "u256" | "i128" | "i256";

const constructors = {
	u8: Uint8Array,
	u16: Uint16Array,
	u32: Uint32Array,
	u64: BigUint64Array,
	i8: Int8Array,
	i16: Int16Array,
	i32: Int32Array,
	i64: BigInt64Array,
	f32: Float32Array,
	f64: Float64Array,
} as const;

/** A new array of zeros for a kind of number. */
export function allocateVector(kind: VectorKind, length: number): VectorArray {
	return new constructors[kind](length);
}

export const vectorWidth: Record<VectorKind | WideKind, number> = {
	u8: 1,
	u16: 2,
	u32: 4,
	u64: 8,
	i8: 1,
	i16: 2,
	i32: 4,
	i64: 8,
	f32: 4,
	f64: 8,
	u128: 16,
	i128: 16,
	u256: 32,
	i256: 32,
};

export function isVectorKind(kind: ColumnKind): kind is VectorKind {
	return kind in constructors;
}

function filterArray<T extends VectorArray>(data: T, mask: Uint8Array, count: number): T {
	const result = new (data.constructor as new (length: number) => T)(count);
	const source = data as unknown as number[];
	const target = result as unknown as number[];
	let n = 0;
	for (let i = 0; i < mask.length; i++) if (mask[i] !== 0) target[n++] = source[i]!;
	return result;
}

/** Copies 64-bit values as pairs of 32-bit words, which avoids making bigints. */
function wordsOf(data: BigArray | BigUint64Array): Int32Array {
	return new Int32Array(data.buffer, data.byteOffset, data.length * 2);
}

/** Numbers of up to 64 bits. */
export class ColumnVector extends Column {
	readonly kind: VectorKind;
	readonly data: VectorArray;
	#words: Int32Array | undefined;

	constructor(kind: VectorKind, data: VectorArray) {
		super();
		this.kind = kind;
		this.data = data;
	}

	static of(kind: VectorKind, values: Iterable<number | bigint>): ColumnVector {
		const list = Array.from(values);
		const data = allocateVector(kind, list.length);
		for (let i = 0; i < list.length; i++) (data as unknown as (number | bigint)[])[i] = list[i]!;
		return new ColumnVector(kind, data);
	}

	get size(): number {
		return this.data.length;
	}

	/** For 64-bit integers: the low and high 32-bit words of each value, over the same memory. */
	get words(): Int32Array {
		if (!this.#words) this.#words = wordsOf(this.data as BigArray);
		return this.#words;
	}

	get(row: number): Value {
		return this.data[row]!;
	}

	/** The value as a JavaScript number; 64-bit integers may lose digits. */
	getNumber(row: number): number {
		return Number(this.data[row]!);
	}

	slice(start: number, end: number): ColumnVector {
		if (start === 0 && end === this.data.length) return this;
		return new ColumnVector(this.kind, this.data.subarray(start, end));
	}

	filter(mask: Uint8Array, count: number): ColumnVector {
		if (count === mask.length) return this;
		if (this.kind === "u64" || this.kind === "i64") {
			const data = allocateVector(this.kind, count) as BigArray;
			const target = wordsOf(data);
			const source = this.words;
			let n = 0;
			for (let i = 0; i < mask.length; i++) {
				if (mask[i] === 0) continue;
				target[n++] = source[2 * i]!;
				target[n++] = source[2 * i + 1]!;
			}
			return new ColumnVector(this.kind, data);
		}
		return new ColumnVector(this.kind, filterArray(this.data, mask, count));
	}

	gather(rows: RowIndexes): ColumnVector {
		const result = allocateVector(this.kind, rows.length);
		if (this.kind === "u64" || this.kind === "i64") {
			const target = wordsOf(result as BigArray);
			const source = this.words;
			for (let i = 0; i < rows.length; i++) {
				const row = rows[i]!;
				if (row < 0) continue;
				target[2 * i] = source[2 * row]!;
				target[2 * i + 1] = source[2 * row + 1]!;
			}
		} else {
			const target = result as NumberArray;
			const source = this.data as NumberArray;
			for (let i = 0; i < rows.length; i++) {
				const row = rows[i]!;
				if (row >= 0) target[i] = source[row]!;
			}
		}
		return new ColumnVector(this.kind, result);
	}

	compare(row: number, other: Column, otherRow: number, nullsLast: number): number {
		const a = this.data[row]!;
		const b = (other as ColumnVector).data[otherRow]!;
		if (a < b) return -1;
		if (a > b) return 1;
		if (a === b) return 0;
		const aNan = Number.isNaN(a);
		const bNan = Number.isNaN(b);
		if (aNan && bNan) return 0;
		return aNan ? nullsLast : -nullsLast;
	}

	isDefaultAt(row: number): boolean {
		const value = this.data[row]!;
		return value === 0 || value === 0n;
	}

	byteSize(): number {
		return this.data.byteLength;
	}

	builder(capacity = 16): VectorBuilder {
		return new VectorBuilder(this.kind, capacity);
	}
}

export class VectorBuilder implements ColumnBuilder {
	readonly kind: VectorKind;
	data: VectorArray;
	size = 0;
	/** The words of {@link data} for 64-bit integers, made when they are needed first. */
	#words: Int32Array | undefined;

	constructor(kind: VectorKind, capacity = 16) {
		this.kind = kind;
		this.data = allocateVector(kind, Math.max(capacity, 4));
	}

	reserve(extra: number): void {
		const needed = this.size + extra;
		if (needed <= this.data.length) return;
		const grown = allocateVector(this.kind, Math.max(needed, this.data.length * 2));
		(grown as Uint8Array).set(this.data.subarray(0, this.size) as Uint8Array);
		this.data = grown;
		this.#words = undefined;
	}

	append(value: Value): void {
		if (this.size === this.data.length) this.reserve(1);
		(this.data as unknown as Value[])[this.size++] = value;
	}

	/** Appends a 64-bit integer given by its low and high 32 bits. */
	appendWords(low: number, high: number): void {
		if (this.size === this.data.length) this.reserve(1);
		if (!this.#words) this.#words = wordsOf(this.data as BigArray);
		this.#words[2 * this.size] = low;
		this.#words[2 * this.size + 1] = high;
		this.size++;
	}

	/** Appends a whole number given as a JavaScript number, to columns of 64 bits, too. */
	appendInteger(value: number): void {
		if (this.kind === "u64" || this.kind === "i64") this.appendWords(value, Math.floor(value / 4294967296));
		else this.append(value);
	}

	appendDefault(): void {
		if (this.size === this.data.length) this.reserve(1);
		(this.data as unknown as Value[])[this.size++] = this.kind === "u64" || this.kind === "i64" ? 0n : 0;
	}

	appendFrom(source: Column, row: number): void {
		if (this.size === this.data.length) this.reserve(1);
		(this.data as unknown as (number | bigint)[])[this.size++] = (source as ColumnVector).data[row]!;
	}

	appendRange(source: Column, start: number, end: number): void {
		this.reserve(end - start);
		(this.data as Uint8Array).set((source as ColumnVector).data.subarray(start, end) as Uint8Array, this.size);
		this.size += end - start;
	}

	pop(count: number): void {
		this.size -= count;
	}

	finish(): ColumnVector {
		const column = new ColumnVector(this.kind, this.data.subarray(0, this.size));
		this.data = allocateVector(this.kind, 4);
		this.#words = undefined;
		this.size = 0;
		return column;
	}
}

/** Reads a number of `words` 64-bit words, lowest first. */
export function readWide(data: BigUint64Array, words: number, row: number, signed: boolean): bigint {
	const base = row * words;
	let value = signed ? BigInt.asIntN(64, data[base + words - 1]!) : data[base + words - 1]!;
	for (let i = words - 2; i >= 0; i--) value = (value << 64n) | data[base + i]!;
	return value;
}

export function writeWide(data: BigUint64Array, words: number, row: number, value: bigint): void {
	const base = row * words;
	let rest = value;
	for (let i = 0; i < words; i++) {
		data[base + i] = rest; // the array keeps the low 64 bits
		rest >>= 64n;
	}
}

/** Integers of 128 and 256 bits, also used for decimals and uuids. */
export class ColumnWide extends Column {
	readonly kind: WideKind;
	/** 64-bit words, lowest first, {@link words} for each row. */
	readonly data: BigUint64Array;
	readonly words: number;
	readonly signed: boolean;

	constructor(kind: WideKind, data: BigUint64Array) {
		super();
		this.kind = kind;
		this.data = data;
		this.words = kind === "u128" || kind === "i128" ? 2 : 4;
		this.signed = kind === "i128" || kind === "i256";
	}

	static of(kind: WideKind, values: Iterable<bigint>): ColumnWide {
		const list = Array.from(values);
		const words = vectorWidth[kind] / 8;
		const data = new BigUint64Array(list.length * words);
		for (let i = 0; i < list.length; i++) writeWide(data, words, i, list[i]!);
		return new ColumnWide(kind, data);
	}

	get size(): number {
		return this.data.length / this.words;
	}

	get(row: number): bigint {
		return readWide(this.data, this.words, row, this.signed);
	}

	slice(start: number, end: number): ColumnWide {
		return new ColumnWide(this.kind, this.data.subarray(start * this.words, end * this.words));
	}

	filter(mask: Uint8Array, count: number): ColumnWide {
		const words = this.words * 2;
		const result = new BigUint64Array(count * this.words);
		const target = wordsOf(result);
		const source = wordsOf(this.data);
		let n = 0;
		for (let i = 0; i < mask.length; i++) if (mask[i] !== 0) for (let w = 0; w < words; w++) target[n++] = source[i * words + w]!;
		return new ColumnWide(this.kind, result);
	}

	gather(rows: RowIndexes): ColumnWide {
		const words = this.words * 2;
		const result = new BigUint64Array(rows.length * this.words);
		const target = wordsOf(result);
		const source = wordsOf(this.data);
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i]!;
			if (row >= 0) for (let w = 0; w < words; w++) target[i * words + w] = source[row * words + w]!;
		}
		return new ColumnWide(this.kind, result);
	}

	compare(row: number, other: Column, otherRow: number): number {
		const b = other as ColumnWide;
		const { words, data } = this;
		for (let i = words - 1; i >= 0; i--) {
			let x = data[row * words + i]!;
			let y = b.data[otherRow * words + i]!;
			if (x === y) continue;
			if (this.signed && i === words - 1) {
				x = BigInt.asIntN(64, x);
				y = BigInt.asIntN(64, y);
			}
			return x < y ? -1 : 1;
		}
		return 0;
	}

	isDefaultAt(row: number): boolean {
		for (let i = 0; i < this.words; i++) if (this.data[row * this.words + i] !== 0n) return false;
		return true;
	}

	byteSize(): number {
		return this.data.byteLength;
	}

	builder(capacity = 16): WideBuilder {
		return new WideBuilder(this.kind, capacity);
	}
}

export class WideBuilder implements ColumnBuilder {
	readonly kind: WideKind;
	readonly words: number;
	data: BigUint64Array;
	size = 0;

	constructor(kind: WideKind, capacity = 16) {
		this.kind = kind;
		this.words = vectorWidth[kind] / 8;
		this.data = new BigUint64Array(Math.max(capacity, 4) * this.words);
	}

	#reserve(extra: number): void {
		const needed = (this.size + extra) * this.words;
		if (needed <= this.data.length) return;
		const grown = new BigUint64Array(Math.max(needed, this.data.length * 2));
		grown.set(this.data.subarray(0, this.size * this.words));
		this.data = grown;
	}

	append(value: Value): void {
		this.#reserve(1);
		writeWide(this.data, this.words, this.size++, value as bigint);
	}

	appendDefault(): void {
		this.append(0n);
	}

	appendFrom(source: Column, row: number): void {
		this.appendRange(source, row, row + 1);
	}

	appendRange(source: Column, start: number, end: number): void {
		this.#reserve(end - start);
		this.data.set((source as ColumnWide).data.subarray(start * this.words, end * this.words), this.size * this.words);
		this.size += end - start;
	}

	pop(count: number): void {
		this.size -= count;
	}

	finish(): ColumnWide {
		const column = new ColumnWide(this.kind, this.data.subarray(0, this.size * this.words));
		this.data = new BigUint64Array(4 * this.words);
		this.size = 0;
		return column;
	}
}
