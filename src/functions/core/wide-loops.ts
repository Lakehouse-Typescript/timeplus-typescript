import { type Column, ColumnConst, ColumnWide, vectorWidth, type WideKind } from "../../columns/index.ts";
import { convertIntegers } from "./numbers.ts";

/**
 * Loops over integers of 128 and 256 bits, which are kept as 2 or 4 words of 64 bits with the lowest first.
 *
 * Every step stays inside of 64 bits, so that the engine can do without allocating a bigint: carries are found by adding the halves of words.
 * An operand moves by `step` words for each row; constants have a step of 0.
 */

type Words = BigUint64Array;
type WideLoop = (a: Words, stepA: number, b: Words, stepB: number, out: Words) => void;

function plus128(a: Words, stepA: number, b: Words, stepB: number, out: Words): void {
	for (let at = 0, i = 0, j = 0; at < out.length; at += 2, i += stepA, j += stepB) {
		const x = a[i]!;
		const y = b[j]!;
		const low = BigInt.asUintN(64, (x & 0xffffffffn) + (y & 0xffffffffn));
		const high = BigInt.asUintN(64, (x >> 32n) + (y >> 32n) + (low >> 32n));
		out[at] = BigInt.asUintN(64, x + y);
		out[at + 1] = BigInt.asUintN(64, a[i + 1]! + b[j + 1]! + (high >> 32n));
	}
}

/** Adds the complement of the other side and 1. */
function minus128(a: Words, stepA: number, b: Words, stepB: number, out: Words): void {
	for (let at = 0, i = 0, j = 0; at < out.length; at += 2, i += stepA, j += stepB) {
		const x = a[i]!;
		const y = b[j]!;
		const low = BigInt.asUintN(64, (x & 0xffffffffn) + 0x100000000n - (y & 0xffffffffn));
		const high = BigInt.asUintN(64, (x >> 32n) + 0xffffffffn - (y >> 32n) + (low >> 32n));
		out[at] = BigInt.asUintN(64, x - y);
		out[at + 1] = BigInt.asUintN(64, a[i + 1]! - b[j + 1]! - 1n + (high >> 32n));
	}
}

function multiply128(a: Words, stepA: number, b: Words, stepB: number, out: Words): void {
	for (let at = 0, i = 0, j = 0; at < out.length; at += 2, i += stepA, j += stepB) {
		const x = a[i]!;
		const y = b[j]!;
		const low = BigInt.asUintN(64, (x & 0xffffffffn) * (y & 0xffffffffn));
		const middle = BigInt.asUintN(64, (x >> 32n) * (y & 0xffffffffn) + (low >> 32n));
		const other = BigInt.asUintN(64, (x & 0xffffffffn) * (y >> 32n) + (middle & 0xffffffffn));
		const high = BigInt.asUintN(64, (x >> 32n) * (y >> 32n) + (middle >> 32n) + (other >> 32n));
		out[at] = BigInt.asUintN(64, x * y);
		out[at + 1] = BigInt.asUintN(64, high + a[i + 1]! * y + x * b[j + 1]!);
	}
}

function plus256(a: Words, stepA: number, b: Words, stepB: number, out: Words): void {
	for (let at = 0, i = 0, j = 0; at < out.length; at += 4, i += stepA, j += stepB) {
		const low0 = BigInt.asUintN(64, (a[i]! & 0xffffffffn) + (b[j]! & 0xffffffffn));
		const high0 = BigInt.asUintN(64, (a[i]! >> 32n) + (b[j]! >> 32n) + (low0 >> 32n));
		const low1 = BigInt.asUintN(64, (a[i + 1]! & 0xffffffffn) + (b[j + 1]! & 0xffffffffn) + (high0 >> 32n));
		const high1 = BigInt.asUintN(64, (a[i + 1]! >> 32n) + (b[j + 1]! >> 32n) + (low1 >> 32n));
		const low2 = BigInt.asUintN(64, (a[i + 2]! & 0xffffffffn) + (b[j + 2]! & 0xffffffffn) + (high1 >> 32n));
		const high2 = BigInt.asUintN(64, (a[i + 2]! >> 32n) + (b[j + 2]! >> 32n) + (low2 >> 32n));
		out[at] = BigInt.asUintN(64, a[i]! + b[j]!);
		out[at + 1] = BigInt.asUintN(64, a[i + 1]! + b[j + 1]! + (high0 >> 32n));
		out[at + 2] = BigInt.asUintN(64, a[i + 2]! + b[j + 2]! + (high1 >> 32n));
		out[at + 3] = BigInt.asUintN(64, a[i + 3]! + b[j + 3]! + (high2 >> 32n));
	}
}

function minus256(a: Words, stepA: number, b: Words, stepB: number, out: Words): void {
	for (let at = 0, i = 0, j = 0; at < out.length; at += 4, i += stepA, j += stepB) {
		const low0 = BigInt.asUintN(64, (a[i]! & 0xffffffffn) + 0x100000000n - (b[j]! & 0xffffffffn));
		const high0 = BigInt.asUintN(64, (a[i]! >> 32n) + 0xffffffffn - (b[j]! >> 32n) + (low0 >> 32n));
		const low1 = BigInt.asUintN(64, (a[i + 1]! & 0xffffffffn) + 0xffffffffn - (b[j + 1]! & 0xffffffffn) + (high0 >> 32n));
		const high1 = BigInt.asUintN(64, (a[i + 1]! >> 32n) + 0xffffffffn - (b[j + 1]! >> 32n) + (low1 >> 32n));
		const low2 = BigInt.asUintN(64, (a[i + 2]! & 0xffffffffn) + 0xffffffffn - (b[j + 2]! & 0xffffffffn) + (high1 >> 32n));
		const high2 = BigInt.asUintN(64, (a[i + 2]! >> 32n) + 0xffffffffn - (b[j + 2]! >> 32n) + (low2 >> 32n));
		out[at] = BigInt.asUintN(64, a[i]! - b[j]!);
		out[at + 1] = BigInt.asUintN(64, a[i + 1]! - b[j + 1]! - 1n + (high0 >> 32n));
		out[at + 2] = BigInt.asUintN(64, a[i + 2]! - b[j + 2]! - 1n + (high1 >> 32n));
		out[at + 3] = BigInt.asUintN(64, a[i + 3]! - b[j + 3]! - 1n + (high2 >> 32n));
	}
}

/** Whether an integer of 256 bits is not negative and has nothing above its first 64 bits. */
function fitsWord(halves: Int32Array, at: number): boolean {
	return (halves[at + 2]! | halves[at + 3]! | halves[at + 4]! | halves[at + 5]! | halves[at + 6]! | halves[at + 7]!) === 0;
}

function multiply256(a: Words, stepA: number, b: Words, stepB: number, out: Words): void {
	// A variable of a loop would be allocated each time.
	const carry = new BigUint64Array(1);
	const halves = new Int32Array(b.buffer, b.byteOffset, b.length * 2);
	const others = new Int32Array(a.buffer, a.byteOffset, a.length * 2);
	for (let at = 0, i = 0, j = 0; at < out.length; at += 4, i += stepA, j += stepB) {
		if (fitsWord(others, 2 * i) && fitsWord(halves, 2 * j)) {
			const x = a[i]!;
			const y = b[j]!;
			const low = BigInt.asUintN(64, (x & 0xffffffffn) * (y & 0xffffffffn));
			const middle = BigInt.asUintN(64, (x >> 32n) * (y & 0xffffffffn) + (low >> 32n));
			const other = BigInt.asUintN(64, (x & 0xffffffffn) * (y >> 32n) + (middle & 0xffffffffn));
			out[at] = BigInt.asUintN(64, x * y);
			out[at + 1] = BigInt.asUintN(64, (x >> 32n) * (y >> 32n) + (middle >> 32n) + (other >> 32n));
			continue;
		}
		for (let k = 0; k < 4; k++) {
			if ((halves[2 * (j + k)]! | halves[2 * (j + k) + 1]!) === 0) continue;
			const y = b[j + k]!;
			carry[0] = 0n;
			for (let word = k; word < 3; word++) {
				const x = a[i + word - k]!;
				const before = out[at + word]!;
				const more = carry[0]!;
				const lows = BigInt.asUintN(64, (x & 0xffffffffn) * (y & 0xffffffffn));
				const left = BigInt.asUintN(64, (x & 0xffffffffn) * (y >> 32n));
				const right = BigInt.asUintN(64, (x >> 32n) * (y & 0xffffffffn));
				const low = BigInt.asUintN(64, (lows & 0xffffffffn) + (before & 0xffffffffn) + (more & 0xffffffffn));
				const high = BigInt.asUintN(
					64,
					(lows >> 32n) + (left & 0xffffffffn) + (right & 0xffffffffn) + (before >> 32n) + (more >> 32n) + (low >> 32n),
				);
				out[at + word] = BigInt.asUintN(64, x * y + before + more);
				carry[0] = BigInt.asUintN(64, (x >> 32n) * (y >> 32n) + (left >> 32n) + (right >> 32n) + (high >> 32n));
			}
			out[at + 3] = BigInt.asUintN(64, out[at + 3]! + a[i + 3 - k]! * y + carry[0]!);
		}
	}
}

export type WideOperation = "plus" | "minus" | "multiply";

const loops: Record<WideOperation, readonly [WideLoop, WideLoop]> = {
	plus: [plus128, plus256],
	minus: [minus128, minus256],
	multiply: [multiply128, multiply256],
};

/** The words of a column of integers and how many of them to go ahead for each row. */
function wideSide(column: Column, kind: WideKind): [Words, number] {
	const { data, words } = convertIntegers(column instanceof ColumnConst ? column.data : column, kind) as ColumnWide;
	return [data, column.isConst ? 0 : words];
}

/** Computes integers of 128 or 256 bits. What does not fit is cut off. */
export function runWide(operation: WideOperation, a: Column, b: Column, kind: WideKind, rows: number): ColumnWide {
	const words = vectorWidth[kind] / 8;
	const out = new BigUint64Array(rows * words);
	loops[operation][words === 2 ? 0 : 1](...wideSide(a, kind), ...wideSide(b, kind), out);
	return new ColumnWide(kind, out);
}

/** Multiplies by a constant. */
export function scaleWide(column: Column, factor: bigint, kind: WideKind, rows: number): Column {
	if (factor === 1n) return convertIntegers(column, kind);
	return runWide("multiply", column, new ColumnConst(ColumnWide.of(kind, [factor]), rows), kind, rows);
}

/** Whether some signed sum or difference is not what it should be. */
export function hasOverflow(operation: "plus" | "minus", a: Column, b: Column, result: ColumnWide): boolean {
	const [x, stepA] = wideSide(a, result.kind);
	const [y, stepB] = wideSide(b, result.kind);
	const [signsA, signsB, signs] = [x, y, result.data].map((words) => new Int32Array(words.buffer, words.byteOffset, words.length * 2));
	const last = result.words * 2 - 1;
	const flip = operation === "minus" ? -1 : 0;
	let wrong = 0;
	for (let row = 0; row < result.size; row++) {
		const sign = signs![row * result.words * 2 + last]!;
		wrong |= (signsA![row * stepA * 2 + last]! ^ sign) & (signsB![row * stepB * 2 + last]! ^ flip ^ sign);
	}
	return wrong < 0;
}

/** For each row -1, 0 or 1, as the first side is less than, equal to or greater than the other one. */
export function compareWords(a: ColumnWide, isConstA: boolean, b: ColumnWide, isConstB: boolean, rows: number): Int8Array {
	const [x, y] = [a.data, b.data].map((words) => new Uint32Array(words.buffer, words.byteOffset, words.length * 2)) as [
		Uint32Array,
		Uint32Array,
	];
	const size = a.words * 2;
	const flip = a.signed ? 0x80000000 : 0;
	const out = new Int8Array(rows);
	for (let row = 0; row < rows; row++) {
		const i = isConstA ? size - 1 : (row + 1) * size - 1;
		const j = isConstB ? size - 1 : (row + 1) * size - 1;
		if (x[i]! !== y[j]!) {
			out[row] = (x[i]! ^ flip) >>> 0 < (y[j]! ^ flip) >>> 0 ? -1 : 1;
			continue;
		}
		let word = 1;
		while (word < size && x[i - word]! === y[j - word]!) word++;
		if (word < size) out[row] = x[i - word]! < y[j - word]! ? -1 : 1;
	}
	return out;
}
