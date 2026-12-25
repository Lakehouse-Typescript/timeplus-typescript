/** What the compressor and the decompressor of Zstandard share: codes of sequences and tables of finite state entropy. */

export const ZSTD_MAGIC = 0xfd2fb528 | 0;
/** Blocks have at most 128 KB. */
export const ZSTD_BLOCK_MAX = 1 << 17;

/** An error with the text that the reference library has for it. */
export class ZstdError extends Error {}

export const corrupted = (): never => {
	throw new ZstdError("Data corruption detected");
};

/** The codes of lengths or offsets: the smallest value of each code and the number of extra bits. */
export interface CodeKind {
	bases: Int32Array;
	bits: Uint8Array;
	/** Counts for blocks that bring no table of their own, and the size of that table. */
	defaults: Int16Array;
	defaultLog: number;
	maxLog: number;
}

/** Codes that stand for one value each at first, and then for ranges of `2 ** bits` values. */
function rangeCodes(first: number, single: number, bits: number[]): { bases: Int32Array; bits: Uint8Array } {
	const all = [...new Array<number>(single).fill(0), ...bits];
	const bases = new Int32Array(all.length);
	let base = first;
	all.forEach((count, code) => {
		bases[code] = base;
		base += 2 ** count;
	});
	return { bases, bits: Uint8Array.from(all) };
}

export const literalLengths: CodeKind = {
	...rangeCodes(0, 16, [1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
	defaults: Int16Array.from([
		4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1, -1, -1, -1, -1,
	]),
	defaultLog: 6,
	maxLog: 9,
};

export const matchLengths: CodeKind = {
	...rangeCodes(3, 32, [1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
	defaults: Int16Array.from([
		1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
		1, -1, -1, -1, -1, -1, -1, -1,
	]),
	defaultLog: 6,
	maxLog: 9,
};

export const offsets: CodeKind = {
	bases: Int32Array.from({ length: 32 }, (_, code) => (2 ** code) | 0),
	bits: Uint8Array.from({ length: 32 }, (_, code) => code),
	defaults: Int16Array.from([1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1]),
	defaultLog: 5,
	maxLog: 8,
};

/** Number of the highest bit that is set. */
export function highBit(value: number): number {
	return 31 - Math.clz32(value);
}

/** Spreads the symbols over the states of a table, as their counts say. A count of -1 means a chance below one state. */
export function spreadSymbols(counts: Int16Array, symbols: number, log: number, out: Uint8Array): void {
	const size = 1 << log;
	const mask = size - 1;
	const step = (size >> 1) + (size >> 3) + 3;
	let top = size;
	for (let s = 0; s < symbols; s++) if (counts[s] === -1) out[--top] = s;
	let at = 0;
	for (let s = 0; s < symbols; s++) {
		for (let i = counts[s]!; i > 0; i--) {
			out[at] = s;
			do at = (at + step) & mask;
			while (at >= top);
		}
	}
}
