/** Bits of strings: `bit_slice`, shifts, and what combines strings of the same length. */
import {
	type Column,
	type ColumnConst,
	ColumnFixedString,
	type ColumnString,
	type ColumnVector,
	StringBuilder,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { convertIntegers, doubleSource, numberShape } from "../core/numbers.ts";
import type { Argument } from "../function.ts";
import { floatsToIntegers } from "./float-integers.ts";

const combine: Record<string, (a: Uint8Array, b: Uint8Array, out: Uint8Array) => void> = {
	bit_and(a, b, out) {
		for (let i = 0; i < out.length; i++) out[i] = a[i]! & b[i]!;
	},
	bit_or(a, b, out) {
		for (let i = 0; i < out.length; i++) out[i] = a[i]! | b[i]!;
	},
	bit_xor(a, b, out) {
		for (let i = 0; i < out.length; i++) out[i] = a[i]! ^ b[i]!;
	},
};

/** `bit_and`, `bit_or` and `bit_xor` of fixed strings of one length. */
export function bitStrings(name: string, a: Column, b: Column, rows: number): Column {
	const left = a.full() as ColumnFixedString;
	const right = b.full() as ColumnFixedString;
	const out = new Uint8Array(rows * left.width);
	combine[name]!(left.chars, right.chars, out);
	return new ColumnFixedString(left.width, out);
}

/** Copies bytes, moved to the left by up to 7 bits. What moves out in front is lost, unless there is a byte for it. */
function moveLeft(source: Uint8Array, from: number, end: number, bits: number, out: Uint8Array, at: number, withFront: boolean): void {
	let to = at;
	if (withFront) out[to++] = source[from]! >> (8 - bits);
	for (let i = from; i < end; i++) {
		const next = i + 1 < end ? source[i + 1]! >> (8 - bits) : 0;
		out[to++] = (source[i]! << bits) | next;
	}
}

/** Copies bytes, moved to the right by up to 7 bits. What moves out at the end is lost. */
function moveRight(source: Uint8Array, from: number, end: number, bits: number, out: Uint8Array, at: number): void {
	for (let i = from; i < end; i++) {
		const before = i > from ? source[i - 1]! << (8 - bits) : 0;
		out[at + i - from] = (source[i]! >> bits) | before;
	}
}

/**
 * Shifts of strings, seen as one long number. A string becomes longer when it goes to the left and shorter to the right, a fixed string keeps its
 * length. Nothing is left when it moves by all of its bits.
 */
export function shiftStrings(isLeft: boolean, text: Column, count: Column, rows: number): Column {
	const data = text.isConst ? (text as ColumnConst).data : text;
	const source = data as ColumnString | ColumnFixedString;
	const fixed = source instanceof ColumnFixedString ? source : undefined;
	const { chars } = source;
	const counts = doubleSource(count.full());
	const fixedOut = new Uint8Array(fixed ? rows * fixed.width : 0);
	const builder = new StringBuilder(rows);
	for (let start = 0; start < rows; start += 4096) {
		const size = Math.min(4096, rows - start);
		const values = counts(start, size);
		for (let i = 0; i < size; i++) {
			const row = start + i;
			const place = text.isConst ? 0 : row;
			const from = fixed ? place * fixed.width : (source as ColumnString).offsets[place]!;
			const end = fixed ? from + fixed.width : (source as ColumnString).offsets[place + 1]!;
			const shift = values[i]!;
			const isGone = shift < 0 || shift >= (end - from) * 8;
			const bytes = Math.floor(shift / 8);
			const bits = shift % 8;
			if (fixed) {
				if (isGone) continue;
				const at = row * fixed.width;
				if (isLeft) moveLeft(chars, from + bytes, end, bits, fixedOut, at, false);
				else moveRight(chars, from, end - bytes, bits, fixedOut, at + bytes);
				continue;
			}
			if (isGone) {
				builder.appendDefault();
				continue;
			}
			const length = isLeft ? end - from + bytes + (bits > 0 ? 1 : 0) : end - from - bytes;
			const at = builder.reserve(length);
			if (isLeft) {
				moveLeft(chars, from, end, bits, builder.chars, at, bits > 0);
				builder.chars.fill(0, at + length - bytes, at + length);
			} else moveRight(chars, from, end - bytes, bits, builder.chars, at);
			builder.commit(at + length);
		}
	}
	return fixed ? new ColumnFixedString(fixed.width, fixedOut) : builder.finish();
}

/** Appends the bits from `start`, which counts from 1, or from the end if it is negative. Without a length all that follow. */
function appendBits(builder: StringBuilder, chars: Uint8Array, from: number, end: number, start: number, length: number | undefined): void {
	if (start === 0 || length === 0) {
		builder.appendDefault();
		return;
	}
	const size = end - from;
	const offset = start > 0 ? start - 1 : -start;
	const bit = start > 0 ? offset % 8 : (8 - (offset % 8)) % 8;
	// bytes from the start of the string, or from its end
	const place = Math.floor(offset / 8) + (start < 0 && bit > 0 ? 1 : 0);
	const isBeforeStart = start < 0 && place > size;
	const remaining = start > 0 ? size - place : place;
	let count = Number.POSITIVE_INFINITY;
	let over = 0;
	if (length !== undefined && length > 0) {
		count = Math.floor((length + bit) / 8);
		over = (length + bit) % 8;
		if (over > 0 && (count > 0 || over > bit)) count++;
	} else if (length !== undefined) {
		count = Math.max(remaining + Math.trunc(length / 8), 0);
		over = 8 + (length % 8);
		if (count === 1 && over <= bit) count = 0;
	}
	const dropped = over > 0 && over < 8 && count <= remaining ? 8 - over : 0;
	let first = from;
	let taken: number;
	if (start > 0) {
		first += Math.min(place, size);
		taken = Math.min(count, Math.max(size - place, 0));
	} else if (isBeforeStart) taken = Math.max(Math.min(size, count + size - place), 0);
	else {
		first = end - place;
		taken = Math.min(count, place);
	}
	if (taken === 0) {
		builder.appendDefault();
		return;
	}
	const shift = isBeforeStart ? 0 : bit;
	const losesByte = shift + dropped >= 8;
	const bytes = losesByte ? taken - 1 : taken;
	const at = builder.reserve(bytes);
	const out = builder.chars;
	const lastMask = losesByte ? 0xff << (shift + dropped - 8) : 0xff << (shift + dropped);
	for (let i = 0; i < bytes; i++) {
		const next = i + 1 < taken ? chars[first + i + 1]! >> (8 - shift) : 0;
		out[at + i] = (chars[first + i]! << shift) | next;
	}
	if (bytes > 0) out[at + bytes - 1]! &= lastMask;
	builder.commit(at + bytes);
}

function wholeNumbers({ column, type }: Argument): Column {
	const full = column.full();
	return numberShape(type)!.float ? floatsToIntegers(full as ColumnVector, "i64") : convertIntegers(full, "i64");
}

register({
	name: "bit_slice",
	returnType(args) {
		if (args.length < 2 || args.length > 3) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Number of arguments for function bit_slice doesn't match: passed ${args.length}, should be 2 or 3`,
			);
		}
		const [text, ...numbers] = args.map(({ type }) => type);
		if (text!.id !== "string" && text!.id !== "fixed_string") {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${text!.name} of argument of function bit_slice`);
		}
		for (const type of numbers) {
			const shape = numberShape(type);
			if (shape && shape.bytes <= 8) continue;
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of second argument of function bit_slice`);
		}
		return types.string;
	},
	execute([text, start, length], _resultType, rows) {
		const source = text!.column.full() as ColumnString | ColumnFixedString;
		// Only a constant start of 0 is an error, and not if everything is constant.
		const isChecked = !text!.column.isConst && start!.column.isConst && (!length || length.column.isConst);
		if (isChecked && Number(start!.column.get(0)) === 0) {
			throw new DbError("ZERO_ARRAY_OR_TUPLE_INDEX", "Indices in strings are 1-based");
		}
		const starts = doubleSource(wholeNumbers(start!));
		const lengths = length && doubleSource(wholeNumbers(length));
		const builder = new StringBuilder(rows, source.chars.length);
		for (let from = 0; from < rows; from += 4096) {
			const count = Math.min(4096, rows - from);
			const [first, size] = [starts(from, count), lengths?.(from, count)];
			for (let i = 0; i < count; i++) {
				const row = from + i;
				const isFixed = source instanceof ColumnFixedString;
				const begin = isFixed ? row * source.width : source.offsets[row]!;
				const end = isFixed ? begin + source.width : source.offsets[row + 1]!;
				appendBits(builder, source.chars, begin, end, first[i]!, size?.[i]);
			}
		}
		return builder.finish();
	},
});
