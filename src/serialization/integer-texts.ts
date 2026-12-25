import { type Column, ColumnString, ColumnVector } from "../columns/index.ts";
import { type Kernels, kernels } from "../common/kernels/index.ts";
import type { DataType } from "../types/index.ts";

/** So many numbers are written at once. */
const CHUNK = 1 << 14;
/** Fewer are not worth the way to the kernel. */
const LEAST = 32;
/** The longest number has 20 characters, and up to 8 bytes more are written. */
const LONGEST = 20;
const SPARE = 8;

const narrow = new Int32Array(CHUNK);

/** Copies the integers of some rows as 64 bits each. */
function copyWide({ kind, data, cells }: ColumnVector, start: number, end: number, words: Int32Array): void {
	if (data.BYTES_PER_ELEMENT === 8) {
		words.set((cells as Int32Array).subarray(2 * start, 2 * end));
		return;
	}
	narrow.set(data.subarray(start, end) as Int32Array);
	const isUnsigned = kind.startsWith("u");
	for (let i = 0; i < end - start; i++) {
		words[2 * i] = narrow[i]!;
		words[2 * i + 1] = isUnsigned ? 0 : narrow[i]! >> 31;
	}
}

function writeInKernel({ run, bytes }: Kernels, column: ColumnVector): ColumnString {
	const rows = column.size;
	const isSigned = column.kind.startsWith("i") ? 1 : 0;
	const offsets = new Uint32Array(rows + 1);
	const size = Math.min(rows, CHUNK);
	const endsAt = 8 * size;
	const textsAt = endsAt + 4 * size;
	const memory = bytes(textsAt + LONGEST * size + SPARE);
	const words = new Int32Array(memory.buffer, 0, 2 * size);
	const ends = new Uint32Array(memory.buffer, endsAt, size);
	const pieces: Uint8Array[] = [];
	let written = 0;
	for (let start = 0; start < rows; start += CHUNK) {
		const count = Math.min(CHUNK, rows - start);
		copyWide(column, start, start + count, words);
		const length = run.integers_write(0, count, isSigned, endsAt, textsAt);
		for (let i = 0; i < count; i++) offsets[start + i + 1] = written + ends[i]!;
		pieces.push(memory.slice(textsAt, textsAt + length));
		written += length;
	}
	if (pieces.length === 1) return new ColumnString(offsets, pieces[0]!);
	const chars = new Uint8Array(written);
	let at = 0;
	for (const piece of pieces) {
		chars.set(piece, at);
		at += piece.length;
	}
	return new ColumnString(offsets, chars);
}

/** The texts of integers of up to 64 bits, or nothing for other columns and where there is no quick way. */
export function integerTexts(column: Column, type: DataType): ColumnString | undefined {
	if (!(column instanceof ColumnVector) || !/^u?int(8|16|32|64)$/.test(type.id) || column.size < LEAST) return undefined;
	const quick = kernels();
	return quick && writeInKernel(quick, column);
}
