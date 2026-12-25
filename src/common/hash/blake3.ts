import type { Digest } from "./digest.ts";
import { viewOf } from "./words.ts";

const CHUNK = 1024;
const BLOCK = 64;
const START = Int32Array.of(0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19);
/** What a block is: the first or the last of a chunk, two hashes of parts, or the end of all. */
const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;

/** Which word of the block goes where in each of the 7 rounds: the same change of places again and again. */
const ORDER = new Uint8Array(7 * 16);
for (let i = 0; i < ORDER.length; i++) {
	ORDER[i] = i < 16 ? i : ORDER[i - 16 - (i & 15) + [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8][i & 15]!]!;
}
/** The four numbers that each step mixes: first the columns, then the diagonals. */
const STEPS = [
	[0, 4, 8, 12],
	[1, 5, 9, 13],
	[2, 6, 10, 14],
	[3, 7, 11, 15],
	[0, 5, 10, 15],
	[1, 6, 11, 12],
	[2, 7, 8, 13],
	[3, 4, 9, 14],
].flat();

const state = new Int32Array(16);
const words = new Int32Array(16);

/** Mixes the block in {@link words} into the hash `chain[at, at + 8)`. */
function mix(chain: Int32Array, at: number, counter: number, size: number, kind: number): void {
	const v = state;
	for (let i = 0; i < 8; i++) v[i] = chain[at + i]!;
	for (let i = 0; i < 4; i++) v[8 + i] = START[i]!;
	v[12] = counter;
	v[13] = Math.floor(counter / 2 ** 32);
	v[14] = size;
	v[15] = kind;
	for (let i = 0; i < 56; i++) {
		const step = (i & 7) << 2;
		const ai = STEPS[step]!;
		const bi = STEPS[step + 1]!;
		const ci = STEPS[step + 2]!;
		const di = STEPS[step + 3]!;
		let a = v[ai]!;
		let b = v[bi]!;
		let c = v[ci]!;
		let d = v[di]!;
		a = (a + b + words[ORDER[2 * i]!]!) | 0;
		d ^= a;
		d = (d >>> 16) | (d << 16);
		c = (c + d) | 0;
		b ^= c;
		b = (b >>> 12) | (b << 20);
		a = (a + b + words[ORDER[2 * i + 1]!]!) | 0;
		d ^= a;
		d = (d >>> 8) | (d << 24);
		c = (c + d) | 0;
		b ^= c;
		b = (b >>> 7) | (b << 25);
		v[ai] = a;
		v[bi] = b;
		v[ci] = c;
		v[di] = d;
	}
	for (let i = 0; i < 8; i++) chain[at + i] = v[i]! ^ v[i + 8]!;
}

/** Hashes one chunk of up to 1024 bytes to `chain[at, at + 8)`. */
function hashChunk(bytes: Uint8Array, start: number, end: number, counter: number, root: number, chain: Int32Array, at: number): void {
	const view = viewOf(bytes);
	chain.set(START, at);
	let p = start;
	do {
		const size = Math.min(end - p, BLOCK);
		if (size === BLOCK) for (let i = 0; i < 16; i++) words[i] = view.getInt32(p + 4 * i, true);
		else {
			words.fill(0);
			for (let i = 0; i < size; i++) words[i >> 2]! |= bytes[p + i]! << (8 * (i & 3));
		}
		const last = p + BLOCK >= end;
		mix(chain, at, counter, size, (p === start ? CHUNK_START : 0) | (last ? CHUNK_END | root : 0));
		p += BLOCK;
	} while (p < end);
}

/** Hashes of finished parts of the text, each twice as large as the next one or more. */
const stack = new Int32Array(8 * 56);

/** Puts the two hashes at the top of the stack together. */
function join(depth: number, root: number): void {
	const at = 8 * (depth - 2);
	for (let i = 0; i < 16; i++) words[i] = stack[at + i]!;
	stack.set(START, at);
	mix(stack, at, 0, BLOCK, PARENT | root);
}

export const blake3: Digest = {
	size: 32,
	blockSize: BLOCK,
	into(bytes, start, end, out, at) {
		let depth = 0;
		let chunks = 0;
		let p = start;
		for (; end - p > CHUNK; p += CHUNK) {
			hashChunk(bytes, p, p + CHUNK, chunks++, 0, stack, 8 * depth++);
			// Parts of the same size are joined at once. There is more text, so none of them is the end of all.
			for (let size = chunks; size % 2 === 0; size /= 2) join(depth--, 0);
		}
		hashChunk(bytes, p, end, chunks, chunks === 0 ? ROOT : 0, stack, 8 * depth++);
		while (depth > 1) {
			join(depth, depth === 2 ? ROOT : 0);
			depth--;
		}
		for (let i = 0; i < 32; i++) out[at + i] = stack[i >> 2]! >>> (8 * (i & 3));
	},
};
