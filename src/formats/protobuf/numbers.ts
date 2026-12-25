import {
	type Column,
	type ColumnBuilder,
	type ColumnVector,
	type ColumnWide,
	isVectorKind,
	readWide,
	VectorBuilder,
	type VectorKind,
	vectorWidth,
	type WideBuilder,
	type WideKind,
} from "../../columns/index.ts";
import { floatToWide, wideToDouble, wideToSingle } from "../../functions/core/extended.ts";
import { float32Text, float64Text } from "../../serialization/write-text.ts";
import type { FieldKind } from "./syntax.ts";

/** Numbers on their way between columns and fields, whose types may differ. */

export type NumberKind = VectorKind | WideKind;

/** Holds one number: an integer as two words, or a float. */
export interface NumberCell {
	low: number;
	high: number;
	value: number;
}

export const isFloatKind = (kind: NumberKind): boolean => kind === "f32" || kind === "f64";
export const isSigned = (kind: NumberKind): boolean => kind.startsWith("i");

/** An integer of 64 bits as the nearest number; `isSingle` prepares it for a float of 32 bits. */
export function wordsToNumber(low: number, high: number, signed: boolean, isSingle = false): number {
	const upper = signed ? high : high >>> 0;
	// What is lost in a double must not decide how the float is rounded.
	const isExact = !isSingle || (upper >= -0x200000 && upper < 0x200000);
	const kept = isExact ? low : (low & ~0x7ff) | ((low & 0x7ff) === 0 ? 0 : 0x800);
	const whole = upper * 4294967296 + (kept >>> 0);
	return isSingle ? Math.fround(whole) : whole;
}

const largestSingle = 3.4028234663852886e38;

/** Makes what turns the number in a cell into another kind, and tells whether it fits; nothing if there is nothing to do. */
export function converter(cell: NumberCell, from: NumberKind, to: NumberKind): (() => boolean) | undefined {
	const signed = isSigned(from);
	if (isFloatKind(to)) {
		if (isFloatKind(from)) {
			return from === "f64" && to === "f32" ? () => !(cell.value > largestSingle || cell.value < -largestSingle) : undefined;
		}
		const isSingle = to === "f32";
		return () => {
			cell.value = wordsToNumber(cell.low, cell.high, signed, isSingle);
			return true;
		};
	}
	// Integers of 128 and 256 bits lose what is too much.
	if (!isVectorKind(from) || !isVectorKind(to)) return undefined;
	const bits = vectorWidth[to] * 8;
	const most = 2 ** (isSigned(to) ? bits - 1 : bits);
	const least = isSigned(to) ? -most : 0;
	if (isFloatKind(from)) {
		// What is no number becomes the least number of a processor.
		const nan = bits === 64 || to === "i32" ? -0x80000000 : 0;
		// The limits are compared as floats, where the least numbers and those just below them are the same.
		const round = from === "f32" ? Math.fround : (value: number) => value;
		const below = round(least - 1);
		return () => {
			const { value } = cell;
			if (Number.isNaN(value)) {
				cell.low = bits === 64 ? 0 : nan;
				cell.high = nan;
				return true;
			}
			if (value <= below || value >= most) return false;
			const whole = Math.trunc(value);
			cell.low = whole | 0;
			cell.high = Math.floor(whole / 4294967296) | 0;
			return true;
		};
	}
	if (bits === 64) return (isSigned(to) ? from === "u64" : signed) ? () => cell.high >= 0 : undefined;
	return () => {
		const value = (signed ? cell.high : cell.high >>> 0) * 4294967296 + (cell.low >>> 0);
		return value >= least && value < most;
	};
}

/** Makes what appends the number in a cell, which was of the kind `from`. */
export function storer(cell: NumberCell, output: ColumnBuilder, from: NumberKind): () => void {
	if (output instanceof VectorBuilder) {
		if (isFloatKind(output.kind)) return () => output.append(cell.value);
		if (vectorWidth[output.kind] === 8) return () => output.appendWords(cell.low, cell.high);
		return () => output.append(cell.low);
	}
	const wide = output as WideBuilder;
	if (isFloatKind(from)) return () => wide.append(floatToWide(cell.value, from === "f32"));
	const signed = isSigned(from);
	const { words } = wide;
	return () => {
		wide.appendDefault();
		const { data, size } = wide;
		const at = (size - 1) * words;
		data[at] = (BigInt(cell.high) << 32n) | BigInt(cell.low >>> 0);
		if (signed && cell.high < 0) data.fill(-1n, at + 1, at + words);
	};
}

/** Makes what puts numbers of a column into a cell. Those of 128 and 256 bits become a float at once if `to` is one. */
export function loader(cell: NumberCell, column: Column, to: NumberKind): (row: number) => void {
	const kind = column.kind as NumberKind;
	if (!isVectorKind(kind)) {
		const { data, words, signed } = column as ColumnWide;
		if (isFloatKind(to)) {
			const convert = to === "f32" ? wideToSingle : wideToDouble;
			return (row) => {
				cell.value = convert(readWide(data, words, row, signed));
			};
		}
		const halves = new Int32Array(data.buffer, data.byteOffset, data.length * 2);
		return (row) => {
			cell.low = halves[row * words * 2]!;
			cell.high = halves[row * words * 2 + 1]!;
		};
	}
	if (vectorWidth[kind] === 8 && kind !== "f64") {
		const { words } = column as ColumnVector;
		return (row) => {
			cell.low = words[2 * row]!;
			cell.high = words[2 * row + 1]!;
		};
	}
	const data = (column as ColumnVector).data as Float64Array;
	if (isFloatKind(kind)) {
		return (row) => {
			cell.value = data[row]!;
		};
	}
	return (row) => {
		const value = data[row]!;
		cell.low = value | 0;
		cell.high = value < 0 ? -1 : 0;
	};
}

export function cellText({ low, high, value }: NumberCell, kind: NumberKind): string {
	if (kind === "f32") return float32Text(value);
	if (kind === "f64") return float64Text(value);
	const whole = (BigInt(high) << 32n) | BigInt(low >>> 0);
	return String(isSigned(kind) ? whole : BigInt.asUintN(64, whole));
}

const names: Readonly<Record<string, string>> = { u: "uint", i: "int", f: "float" };
export const kindName = (kind: NumberKind): string => `${names[kind[0]!]}${kind.slice(1)}`;

/** Numbers that Proton takes for those of a field when it reads; it does not ask how many bits integers may have. */
export const readKinds: Readonly<Partial<Record<FieldKind, NumberKind>>> = {
	int32: "i64",
	sint32: "i64",
	int64: "i64",
	sint64: "i64",
	uint32: "u64",
	uint64: "u64",
	fixed32: "u32",
	sfixed32: "i32",
	fixed64: "u64",
	sfixed64: "i64",
	float: "f32",
	double: "f64",
	bool: "u64",
	enum: "i64",
};

/** The numbers that fields can have by their types. */
export const fieldKinds: Readonly<Partial<Record<FieldKind, NumberKind>>> = {
	...readKinds,
	int32: "i32",
	sint32: "i32",
	uint32: "u32",
	enum: "i32",
};
