import { allocateVector, type Column, ColumnVector, type NumberArray, type VectorArray, type VectorKind } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import { type ArrayType, type DataType, type DateTime64Type, type IntegerType, isDecimal, type TupleType } from "../types/index.ts";

/** How the numbers of a column are held: as floats, as integers of at most 32 bits, as 64-bit words or as wider integers. */
export type NumberForm = "float" | "small" | "words" | "wide";

export function numberForm(type: DataType): NumberForm {
	const { kind } = type as IntegerType;
	if (kind === "f32" || kind === "f64") return "float";
	if (kind === "u64" || kind === "i64") return "words";
	return /^[ui](128|256)$/.test(kind) ? "wide" : "small";
}

const TWO_63 = 2 ** 63;
const TWO_32 = 4294967296;
const TWO_64 = 1n << 64n;

/** Rounds to 64 significant bits, as an 80-bit float does. */
function roundToExtended(value: bigint): bigint {
	if (value < TWO_64) return value;
	const shift = BigInt(value.toString(2).length - 64);
	const half = 1n << (shift - 1n);
	const rest = value & ((1n << shift) - 1n);
	let digits = value >> shift;
	if (rest > half || (rest === half && (digits & 1n) === 1n)) digits++;
	return digits << shift;
}

/** An integer of 128 or 256 bits as a float, with the roundings of Proton, which goes through 80-bit floats word by word. */
export function wideToNumber(value: bigint, bits = 256): number {
	const magnitude = value < 0n ? -value : value;
	if (magnitude < TWO_64) return Number(value);
	let result = 0n;
	for (let shift = BigInt(bits - 64); shift >= 0n; shift -= 64n) {
		const before = result;
		result = roundToExtended(result * (TWO_64 - 1n));
		result = roundToExtended(result + before);
		result = roundToExtended(result + ((magnitude >> shift) & (TWO_64 - 1n)));
	}
	return value < 0n ? -Number(result) : Number(result);
}

const SIGN_BIT = 1n << 63n;

/** What x86 makes of a float as a signed 64-bit integer: digits after the point are cut off, and too large numbers give the least one. */
export function floatToInt64(value: number): bigint {
	const whole = Math.trunc(value);
	return whole >= -TWO_63 && whole < TWO_63 ? BigInt(whole) : -SIGN_BIT;
}

export function floatToUInt64(value: number): bigint {
	const near = floatToInt64(value);
	return BigInt.asUintN(64, near < 0n ? near | floatToInt64(value - TWO_63) : near);
}

/** Zero in place of what is negative or no number. */
export const atLeastZero = (value: number): number => (Number.isNaN(value) ? 0 : Math.max(value, 0));

export const POWERS_OF_TEN: readonly bigint[] = Array.from({ length: 77 }, (_, power) => 10n ** BigInt(power));

export function decimalScale(type: DataType): number {
	return isDecimal(type) ? type.scale : 0;
}

/** A decimal without its scale as a float. */
export function decimalToNumber(value: number | bigint, scale: number): number {
	const whole = typeof value === "bigint" ? wideToNumber(value) : value;
	return whole / wideToNumber(POWERS_OF_TEN[scale]!);
}

/** Reads numbers of a column as floats, as `static_cast<Float64>` does. Decimals keep their scale out. */
export function floatReader(type: DataType, column: Column): (row: number) => number {
	const form = numberForm(type);
	if (form === "wide") return (row) => wideToNumber(column.get(row) as bigint);
	const { data } = column as ColumnVector;
	if (form === "words") {
		const { words } = column as ColumnVector;
		if ((column as ColumnVector).kind === "u64") return (row) => (words[2 * row + 1]! >>> 0) * TWO_32 + (words[2 * row]! >>> 0);
		return (row) => words[2 * row + 1]! * TWO_32 + (words[2 * row]! >>> 0);
	}
	if (data instanceof Float64Array) return (row) => data[row]!;
	return (row) => (data as NumberArray)[row]!;
}

/** The name of the column of a type, as messages call it. */
function columnName(type: DataType): string {
	if (type.id === "array") return `array(${columnName((type as ArrayType).nested)})`;
	if (type.id === "tuple") return `tuple(${(type as TupleType).elements.map(columnName).join(", ")})`;
	if (type.id === "bool") return "uint8";
	if (type.id === "date") return "uint16";
	if (type.id === "date32") return "int32";
	if (type.id === "datetime") return "uint32";
	if (type.id.startsWith("enum")) return type.id.replace("enum", "int");
	return /^(decimal|datetime64)/.test(type.id) ? type.id : type.name;
}

/** Fails because a type has no numbers. */
export function noNumber(type: DataType, method: string, target: string): never {
	if (/^(ipv4|ipv6|uuid)$/.test(type.id)) return fail("NOT_IMPLEMENTED", `Cannot get the value of ${type.id} as ${target}`);
	return fail("NOT_IMPLEMENTED", `Method ${method} is not supported for ${columnName(type)}`);
}

/** Reads numbers of a column as floats, decimals and `datetime64` with their scale (`getFloat64`). */
export function scaledReader(type: DataType, column: Column): (row: number) => number {
	const hasNumbers = numericWidth(type) > 0 || isDecimal(type) || /^(date|date32|datetime|datetime64|interval.*)$/.test(type.id);
	if (!hasNumbers) return () => noNumber(type, "getFloat64", "float64");
	const read = floatReader(type, column);
	const scale = type.id === "datetime64" ? (type as DateTime64Type).scale : decimalScale(type);
	if (scale === 0) return read;
	const power = wideToNumber(POWERS_OF_TEN[scale]!);
	return (row) => read(row) / power;
}

export const CHUNK = 16384;
const scratch = new Float64Array(CHUNK);
const signedScratch = new Float64Array(CHUNK);

/** Rows `[start, end)`, at most {@link CHUNK} of them, as floats. Valid until the next call. */
export function floatsOf(data: VectorArray, start: number, end: number): Float64Array {
	const part = data.subarray(start, end) as NumberArray;
	if (part instanceof Float64Array) return part;
	scratch.set(part);
	return scratch;
}

const signedWords = new Int32Array(signedScratch.buffer);

/** Copies `count` values; those with a zero in `mask`, which holds only 0 and 1, become 0, and the others are multiplied by their `delta`. */
export function maskedFloats(
	values: Float64Array,
	count: number,
	start: number,
	mask: Uint8Array | undefined,
	maskStart: number,
	delta: Int8Array | undefined,
): Float64Array {
	if (!mask && !delta) return values;
	if (delta) for (let i = 0; i < count; i++) signedScratch[i] = values[i]! * delta[start + i]!;
	if (mask) {
		// bits instead of a condition, which would be hard to foresee for the processor
		const from = delta ? signedWords : new Int32Array(values.buffer, values.byteOffset, 2 * count);
		for (let i = 0; i < count; i++) {
			const bits = -mask[maskStart + i]!;
			signedWords[2 * i] = from[2 * i]! & bits;
			signedWords[2 * i + 1] = from[2 * i + 1]! & bits;
		}
	}
	return signedScratch;
}

const lanes = new Float64Array(16);

function addToLanes(values: Float64Array, count: number): void {
	let a0 = lanes[0]!;
	let a1 = lanes[1]!;
	let a2 = lanes[2]!;
	let a3 = lanes[3]!;
	let a4 = lanes[4]!;
	let a5 = lanes[5]!;
	let a6 = lanes[6]!;
	let a7 = lanes[7]!;
	let a8 = lanes[8]!;
	let a9 = lanes[9]!;
	let a10 = lanes[10]!;
	let a11 = lanes[11]!;
	let a12 = lanes[12]!;
	let a13 = lanes[13]!;
	let a14 = lanes[14]!;
	let a15 = lanes[15]!;
	for (let i = 0; i < count; i += 16) {
		a0 += values[i]!;
		a1 += values[i + 1]!;
		a2 += values[i + 2]!;
		a3 += values[i + 3]!;
		a4 += values[i + 4]!;
		a5 += values[i + 5]!;
		a6 += values[i + 6]!;
		a7 += values[i + 7]!;
		a8 += values[i + 8]!;
		a9 += values[i + 9]!;
		a10 += values[i + 10]!;
		a11 += values[i + 11]!;
		a12 += values[i + 12]!;
		a13 += values[i + 13]!;
		a14 += values[i + 14]!;
		a15 += values[i + 15]!;
	}
	lanes[0] = a0;
	lanes[1] = a1;
	lanes[2] = a2;
	lanes[3] = a3;
	lanes[4] = a4;
	lanes[5] = a5;
	lanes[6] = a6;
	lanes[7] = a7;
	lanes[8] = a8;
	lanes[9] = a9;
	lanes[10] = a10;
	lanes[11] = a11;
	lanes[12] = a12;
	lanes[13] = a13;
	lanes[14] = a14;
	lanes[15] = a15;
}

/**
 * Adds rows `[start, end)` to `sum` in the order of Proton: sixteen sums side by side, which come together at the end.
 * That is what it does for a whole block in one group; `mask` is by row from `start` on.
 */
export function sumInLanes(sum: number, data: VectorArray, start: number, end: number, mask?: Uint8Array, delta?: Int8Array): number {
	lanes.fill(0);
	let total = sum;
	const unrolled = start + Math.floor((end - start) / 16) * 16;
	for (let from = start; from < unrolled; from += CHUNK) {
		const count = Math.min(CHUNK, unrolled - from);
		addToLanes(maskedFloats(floatsOf(data, from, from + count), count, from, mask, from - start, delta), count);
	}
	for (let i = 0; i < 16; i++) total += lanes[i]!;
	if (unrolled === end) return total;
	const rest = maskedFloats(floatsOf(data, unrolled, end), end - unrolled, unrolled, mask, unrolled - start, delta);
	let last = 0;
	for (let i = 0; i < end - unrolled; i++) last += rest[i]!;
	return total + last;
}

/** {@link sumInLanes} for sums of 32-bit floats, which have 32 lanes. */
export function sumInLanes32(sum: number, data: VectorArray, start: number, end: number, mask?: Uint8Array, delta?: Int8Array): number {
	const partial = new Float32Array(32);
	let total = sum;
	let last = 0;
	const unrolled = start + Math.floor((end - start) / 32) * 32;
	for (let from = start; from < end; from += CHUNK) {
		const count = Math.min(CHUNK, end - from);
		const values = maskedFloats(floatsOf(data, from, from + count), count, from, mask, from - start, delta);
		const full = Math.min(count, Math.max(unrolled - from, 0));
		for (let i = 0; i < full; i++) partial[i & 31]! += values[i]!;
		for (let i = full; i < count; i++) last = Math.fround(last + values[i]!);
	}
	for (let i = 0; i < 32; i++) total = Math.fround(total + partial[i]!);
	return Math.fround(total + last);
}

/**
 * Sums of 64-bit and smaller integers, one for each group, exact or modulo 2^64.
 * The value is `low + high * 2^32 + top * 2^64`, where parts may be too large until {@link carry} brings them in order.
 */
export class IntegerTotals {
	/** `low` and `high` of each group. */
	#parts: Float64Array = new Float64Array(0);
	#top: Float64Array | undefined;
	count = 0;
	/** How many numbers were added at most to one group since the last {@link carry}. */
	#added = 0;

	constructor(exact: boolean) {
		if (exact) this.#top = new Float64Array(0);
	}

	/** Bytes of a sum in {@link toWords}. */
	get width(): number {
		return this.#top ? 16 : 8;
	}

	ensure(count: number): void {
		if (count <= this.count) return;
		this.count = count;
		if (2 * count <= this.#parts.length) return;
		const length = Math.max(count, this.#parts.length, 16);
		this.#parts = copyInto(new Float64Array(2 * length), this.#parts);
		if (this.#top) this.#top = copyInto(new Float64Array(length), this.#top);
	}

	carry(): void {
		if (this.#added === 0) return;
		const { count } = this;
		const parts = this.#parts;
		const top = this.#top;
		for (let i = 0; i < count; i++) {
			const fromLow = Math.floor(parts[2 * i]! / TWO_32);
			parts[2 * i]! -= fromLow * TWO_32;
			const sum = parts[2 * i + 1]! + fromLow;
			const fromHigh = Math.floor(sum / TWO_32);
			parts[2 * i + 1] = sum - fromHigh * TWO_32;
			if (top) top[i]! += fromHigh;
		}
		this.#added = 0;
	}

	/** Makes sure that `count` more numbers fit. */
	#room(count: number): void {
		if (this.#added + count > 2_000_000) this.carry();
		this.#added += count;
	}

	add(groups: Uint32Array, column: ColumnVector, start: number, end: number, delta?: Int8Array): void {
		const isWords = column.kind === "u64" || column.kind === "i64";
		for (let from = start; from < end; from += CHUNK) {
			const count = Math.min(CHUNK, end - from);
			this.#room(count);
			if (isWords) this.#addWords(groups, column.words, from, from + count, delta);
			else this.#addSmall(groups, maskedFloats(floatsOf(column.data, from, from + count), count, from, undefined, 0, delta), from, count);
		}
	}

	#addSmall(groups: Uint32Array, values: Float64Array, start: number, count: number): void {
		const parts = this.#parts;
		for (let i = 0; i < count; i++) parts[2 * groups[start + i]!]! += values[i]!;
	}

	#addWords(groups: Uint32Array, words: Int32Array, start: number, end: number, delta: Int8Array | undefined): void {
		const parts = this.#parts;
		if (delta) {
			for (let i = start; i < end; i++) {
				const at = 2 * groups[i]!;
				parts[at]! += (words[2 * i]! >>> 0) * delta[i]!;
				parts[at + 1]! += words[2 * i + 1]! * delta[i]!;
			}
			return;
		}
		for (let i = start; i < end; i++) {
			const at = 2 * groups[i]!;
			parts[at]! += words[2 * i]! >>> 0;
			parts[at + 1]! += words[2 * i + 1]!;
		}
	}

	addToOne(group: number, column: ColumnVector, start: number, end: number, mask?: Uint8Array, delta?: Int8Array): void {
		if (delta && !mask && (column.kind === "u32" || column.kind === "i32"))
			this.#addWrapped(group, column.data as Uint32Array, start, end, delta);
		const isWords = column.kind === "u64" || column.kind === "i64";
		for (let from = start; from < end; from += CHUNK) {
			const count = Math.min(CHUNK, end - from);
			let low = 0;
			let high = 0;
			if (isWords) {
				const { words } = column;
				if (mask || delta) {
					for (let i = from; i < from + count; i++) {
						const factor = (mask ? mask[i - start]! : 1) * (delta ? delta[i]! : 1);
						low += (words[2 * i]! >>> 0) * factor;
						high += words[2 * i + 1]! * factor;
					}
				} else {
					const stop = 2 * (from + count);
					for (let i = 2 * from; i < stop; i += 2) {
						low += words[i]! >>> 0;
						high += words[i + 1]!;
					}
				}
			} else {
				const values = maskedFloats(floatsOf(column.data, from, from + count), count, from, mask, from - start, delta);
				for (let i = 0; i < count; i++) low += values[i]!;
			}
			this.#addParts(group, low, high);
		}
	}

	/** Proton multiplies integers of 32 bits with the change in 32 bits, except for the last up to 15: adds what is wrong by that. */
	#addWrapped(group: number, data: Uint32Array | Int32Array, start: number, end: number, delta: Int8Array): void {
		const isSigned = data instanceof Int32Array;
		const stop = start + ((end - start) & ~15);
		let wrapped = 0;
		for (let row = start; row < stop; row++) {
			const value = data[row]! * delta[row]!;
			if ((isSigned ? value | 0 : value >>> 0) !== value) wrapped += value < 0 ? 1 : -1;
		}
		this.#addParts(group, 0, wrapped);
	}

	/** Adds `low + high * 2^32` to a group. */
	#addParts(group: number, low: number, high: number): void {
		this.#room(1);
		const fromLow = Math.floor(low / TWO_32);
		this.#parts[2 * group]! += low - fromLow * TWO_32;
		const sum = high + fromLow;
		const fromHigh = Math.floor(sum / TWO_32);
		this.#parts[2 * group + 1]! += sum - fromHigh * TWO_32;
		if (this.#top) this.#top[group]! += fromHigh;
	}

	addValue(group: number, value: bigint): void {
		this.#room(1);
		this.#parts[2 * group]! += Number(value & 0xffffffffn);
		this.#parts[2 * group + 1]! += Number((value >> 32n) & 0xffffffffn);
		if (this.#top) this.#top[group]! += Number(value >> 64n);
	}

	/** The sum; modulo 2^64 unless the sums are exact. */
	get(group: number): bigint {
		const top = this.#top ? this.#top[group]! : 0;
		const value = BigInt(this.#parts[2 * group]!) + (BigInt(this.#parts[2 * group + 1]!) << 32n) + (BigInt(top) << 64n);
		return this.#top ? value : BigInt.asIntN(64, value);
	}

	/** The sum of a group as a float, for averages. Call {@link carry} first. */
	getFloat(group: number, signed: boolean): number {
		if (this.#top) return wideToNumber(this.get(group), 128);
		const high = this.#parts[2 * group + 1]!;
		return (signed ? high | 0 : high) * TWO_32 + this.#parts[2 * group]!;
	}

	/** Adds what {@link toWords} gave to the sums of `groups`. */
	addWords(groups: Uint32Array, words: Int32Array, count: number): void {
		const top = this.#top;
		const width = top ? 4 : 2;
		for (let from = 0; from < count; from += CHUNK) {
			const to = Math.min(count, from + CHUNK);
			this.#room(to - from);
			const parts = this.#parts;
			for (let i = from; i < to; i++) {
				const group = groups[i]!;
				parts[2 * group]! += words[width * i]! >>> 0;
				parts[2 * group + 1]! += words[width * i + 1]! >>> 0;
				if (top) top[group]! += (words[width * i + 2]! >>> 0) + words[width * i + 3]! * TWO_32;
			}
		}
	}

	reset(group: number): void {
		this.#parts[2 * group] = 0;
		this.#parts[2 * group + 1] = 0;
		if (this.#top) this.#top[group] = 0;
	}

	/** Writes the sums of groups as integers of 64 or, if they are exact, 128 bits. */
	toWords(groups: Uint32Array): BigUint64Array {
		this.carry();
		const parts = this.#parts;
		const top = this.#top;
		const width = top ? 4 : 2;
		const words = new Int32Array(groups.length * width);
		for (let i = 0; i < groups.length; i++) {
			const group = groups[i]!;
			words[width * i] = parts[2 * group]!;
			words[width * i + 1] = parts[2 * group + 1]!;
			if (top) {
				words[width * i + 2] = top[group]!;
				words[width * i + 3] = Math.floor(top[group]! / TWO_32);
			}
		}
		return new BigUint64Array(words.buffer);
	}
}

/** Some values of an array, for {@link GroupedStates.save}. */
export function writePicked(output: ByteWriter, values: Float64Array | Float32Array | Uint32Array, groups: Uint32Array): void {
	const picked = new (values.constructor as Float64ArrayConstructor)(groups.length);
	for (let i = 0; i < groups.length; i++) picked[i] = values[groups[i]!]!;
	output.raw(picked);
}

/** Bytes that begin at a place that is good for any array. */
export const alignedBytes = (input: ByteReader, size: number): ArrayBuffer => new Uint8Array(input.take(size)).buffer;

function copyInto(target: Float64Array, source: Float64Array): Float64Array {
	target.set(source);
	return target;
}

const numericIds = /^(?:u?int|float|enum)(\d+)$/;

/** Bytes of a value if the type is an integer, a float or an enum, else 0. Proton has faster tables for these than for all other types. */
export function numericWidth(type: DataType): number {
	if (type.id === "bool") return 1;
	const match = numericIds.exec(type.id);
	return match ? Number(match[1]) / 8 : 0;
}

/** A column of numbers with up to 64 bits from their words. */
export function columnFromWords(type: DataType, words: Int32Array): ColumnVector {
	const count = words.length / 2;
	const { kind } = type as IntegerType;
	const data = allocateVector(kind as VectorKind, count);
	if (data.BYTES_PER_ELEMENT === 8) new Int32Array(data.buffer, data.byteOffset, words.length).set(words);
	else {
		const target = data instanceof Float32Array ? new Int32Array(data.buffer, data.byteOffset, count) : (data as NumberArray);
		for (let i = 0; i < count; i++) target[i] = words[2 * i]!;
	}
	return new ColumnVector(kind as VectorKind, data);
}
