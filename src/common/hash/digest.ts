/** The digests MD4, MD5 and SHA, with a block at a time as they are defined, and HMAC. */
import { nodeModule } from "../node.ts";
import { viewOf } from "./words.ts";

/** A hash function whose result is a number of bytes. */
export interface Digest {
	/** Number of bytes of the result. */
	readonly size: number;
	/** Number of bytes that are mixed at a time. */
	readonly blockSize: number;
	/** Hashes the bytes `[start, end)` to `out` from `at`. */
	into(bytes: Uint8Array, start: number, end: number, out: Uint8Array, at: number): void;
}

/** From this size on a call into Node.js is faster; for digests of 64-bit numbers it always is. */
const WORTH_A_CALL = 256;

interface Definition {
	/** Name in Node.js, if it is always there. */
	readonly name?: string;
	readonly size: number;
	readonly blockSize: 64 | 128;
	/** Words are read and written with the lowest byte first. */
	readonly littleEndian: boolean;
	readonly start: ArrayLike<number>;
	/** Mixes a block of the words into the state. */
	mix(state: Int32Array, words: Int32Array): void;
}

function makeDigest({ name, size, blockSize, littleEndian, start: initial, mix }: Definition): Digest {
	const state = new Int32Array(initial.length);
	const words = new Int32Array(80 * 2);
	const last = new Uint8Array(blockSize * 2);
	const lastView = new DataView(last.buffer);
	const callSize = name === undefined ? Number.POSITIVE_INFINITY : blockSize === 128 ? 0 : WORTH_A_CALL;
	const mixBlocks = (view: DataView, start: number, end: number): void => {
		for (let p = start; p < end; p += blockSize) {
			for (let i = 0; i < blockSize >> 2; i++) words[i] = view.getInt32(p + 4 * i, littleEndian);
			mix(state, words);
		}
	};
	const own = (bytes: Uint8Array, start: number, end: number, out: Uint8Array, at: number): void => {
		state.set(initial);
		const rest = (end - start) % blockSize;
		mixBlocks(viewOf(bytes), start, end - rest);
		// Behind the text come a bit, zeros, and the number of its bits in 8 or 16 bytes.
		last.fill(0);
		for (let i = 0; i < rest; i++) last[i] = bytes[end - rest + i]!;
		last[rest] = 0x80;
		const padded = rest + 1 + blockSize / 8 > blockSize ? 2 * blockSize : blockSize;
		const bits = end - start;
		lastView.setInt32(padded - (littleEndian ? 8 : 4), bits << 3, littleEndian);
		lastView.setInt32(padded - (littleEndian ? 4 : 8), Math.floor(bits / 2 ** 29), littleEndian);
		mixBlocks(lastView, 0, padded);
		for (let i = 0; i < size; i++) out[at + i] = state[i >> 2]! >>> (littleEndian ? 8 * (i & 3) : 24 - 8 * (i & 3));
	};
	return {
		size,
		blockSize,
		into(bytes, start, end, out, at) {
			const crypto = end - start >= callSize ? nodeModule("node:crypto") : undefined;
			if (crypto) out.set(crypto.createHash(name!).update(bytes.subarray(start, end)).digest(), at);
			else own(bytes, start, end, out, at);
		},
	};
}

const MD_START = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];

/** For each round of 16 steps: which word comes first and how far the next one is, or the order itself; and the turns. */
const MD5_TURNS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const MD5_WORDS = [1, 0, 5, 1, 3, 5, 7, 0];
const MD5_CONSTANTS = Int32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));

export const md5 = makeDigest({
	name: "md5",
	size: 16,
	blockSize: 64,
	littleEndian: true,
	start: MD_START,
	mix(state, words) {
		let a = state[0]!;
		let b = state[1]!;
		let c = state[2]!;
		let d = state[3]!;
		for (let i = 0; i < 64; i++) {
			const round = i >> 4;
			let mixed: number;
			if (round === 0) mixed = d ^ (b & (c ^ d));
			else if (round === 1) mixed = c ^ (d & (b ^ c));
			else if (round === 2) mixed = b ^ c ^ d;
			else mixed = c ^ (b | ~d);
			const word = words[(MD5_WORDS[2 * round]! * i + MD5_WORDS[2 * round + 1]!) & 15]!;
			const sum = (a + mixed + word + MD5_CONSTANTS[i]!) | 0;
			const turn = MD5_TURNS[4 * round + (i & 3)]!;
			a = d;
			d = c;
			c = b;
			b = (b + ((sum << turn) | (sum >>> (32 - turn)))) | 0;
		}
		state[0]! += a;
		state[1]! += b;
		state[2]! += c;
		state[3]! += d;
	},
});

const MD4_TURNS = [3, 7, 11, 19, 3, 5, 9, 13, 3, 9, 11, 15];
const MD4_WORDS = [
	[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
	[0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15],
	[0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15],
].flat();
const MD4_CONSTANTS = [0, 0x5a827999, 0x6ed9eba1];

export const md4 = makeDigest({
	size: 16,
	blockSize: 64,
	littleEndian: true,
	start: MD_START,
	mix(state, words) {
		let a = state[0]!;
		let b = state[1]!;
		let c = state[2]!;
		let d = state[3]!;
		for (let i = 0; i < 48; i++) {
			const round = i >> 4;
			const mixed = round === 0 ? d ^ (b & (c ^ d)) : round === 1 ? (b & c) | (d & (b | c)) : b ^ c ^ d;
			const sum = (a + mixed + words[MD4_WORDS[i]!]! + MD4_CONSTANTS[round]!) | 0;
			const turn = MD4_TURNS[4 * round + (i & 3)]!;
			a = d;
			d = c;
			c = b;
			b = (sum << turn) | (sum >>> (32 - turn));
		}
		state[0]! += a;
		state[1]! += b;
		state[2]! += c;
		state[3]! += d;
	},
});

export const sha1 = makeDigest({
	name: "sha1",
	size: 20,
	blockSize: 64,
	littleEndian: false,
	start: [...MD_START, 0xc3d2e1f0],
	mix(state, words) {
		for (let i = 16; i < 80; i++) {
			const word = words[i - 3]! ^ words[i - 8]! ^ words[i - 14]! ^ words[i - 16]!;
			words[i] = (word << 1) | (word >>> 31);
		}
		let a = state[0]!;
		let b = state[1]!;
		let c = state[2]!;
		let d = state[3]!;
		let e = state[4]!;
		for (let i = 0; i < 80; i++) {
			let mixed: number;
			if (i < 20) mixed = (d ^ (b & (c ^ d))) + 0x5a827999;
			else if (i < 40) mixed = (b ^ c ^ d) + 0x6ed9eba1;
			else if (i < 60) mixed = ((b & c) | (d & (b | c))) + 0x8f1bbcdc;
			else mixed = (b ^ c ^ d) + 0xca62c1d6;
			const sum = (((a << 5) | (a >>> 27)) + mixed + e + words[i]!) | 0;
			e = d;
			d = c;
			c = (b << 30) | (b >>> 2);
			b = a;
			a = sum;
		}
		state[0]! += a;
		state[1]! += b;
		state[2]! += c;
		state[3]! += d;
		state[4]! += e;
	},
});

const PRIMES: bigint[] = [];
for (let n = 2n; PRIMES.length < 80; n++) if (PRIMES.every((prime) => n % prime !== 0n)) PRIMES.push(n);

/** The first 64 bits behind the point of the square or cube root of a prime, high word first. */
function rootWords(prime: bigint, degree: 2n | 3n): [number, number] {
	const target = prime << (64n * degree);
	let root = 1n << 68n;
	for (;;) {
		const next = ((degree - 1n) * root + target / root ** (degree - 1n)) / degree;
		if (next >= root) break;
		root = next;
	}
	return [Number((root >> 32n) & 0xffffffffn), Number(root & 0xffffffffn)];
}

/** Pairs of words, high word first. The high words alone are the constants of SHA-256. */
const SHA2_CONSTANTS = Int32Array.from(PRIMES.flatMap((prime) => rootWords(prime, 3n)));
const SHA2_START = PRIMES.slice(0, 16).flatMap((prime) => rootWords(prime, 2n));
const everySecond = (words: number[], first: number): number[] => words.filter((_, i) => i % 2 === first);
const SHA256_CONSTANTS = SHA2_CONSTANTS.filter((_, i) => i % 2 === 0 && i < 128);

function mixSha256(state: Int32Array, words: Int32Array): void {
	for (let i = 16; i < 64; i++) {
		const x = words[i - 15]!;
		const y = words[i - 2]!;
		const s = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
		const t = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
		words[i] = words[i - 16]! + s + words[i - 7]! + t;
	}
	let a = state[0]!;
	let b = state[1]!;
	let c = state[2]!;
	let d = state[3]!;
	let e = state[4]!;
	let f = state[5]!;
	let g = state[6]!;
	let h = state[7]!;
	for (let i = 0; i < 64; i++) {
		const s = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
		const first = (h + s + (g ^ (e & (f ^ g))) + SHA256_CONSTANTS[i]! + words[i]!) | 0;
		const t = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
		const second = (t + ((a & b) | (c & (a | b)))) | 0;
		h = g;
		g = f;
		f = e;
		e = (d + first) | 0;
		d = c;
		c = b;
		b = a;
		a = (first + second) | 0;
	}
	state[0]! += a;
	state[1]! += b;
	state[2]! += c;
	state[3]! += d;
	state[4]! += e;
	state[5]! += f;
	state[6]! += g;
	state[7]! += h;
}

export const sha256 = makeDigest({
	name: "sha256",
	size: 32,
	blockSize: 64,
	littleEndian: false,
	start: everySecond(SHA2_START.slice(0, 16), 0),
	mix: mixSha256,
});

export const sha224 = makeDigest({
	name: "sha224",
	size: 28,
	blockSize: 64,
	littleEndian: false,
	start: everySecond(SHA2_START.slice(16), 1),
	mix: mixSha256,
});

/** The eight numbers of 64 bits while a block is mixed. */
const wide = new Int32Array(16);

/** The words come in pairs with the high one first. Sums of low words are made of plain numbers, which hold the carry. */
function mixSha512(state: Int32Array, words: Int32Array): void {
	for (let i = 32; i < 160; i += 2) {
		const xh = words[i - 30]!;
		const xl = words[i - 29]!;
		const yh = words[i - 4]!;
		const yl = words[i - 3]!;
		const sl = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25));
		const sh = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7);
		const tl = ((yl >>> 19) | (yh << 13)) ^ ((yh >>> 29) | (yl << 3)) ^ ((yl >>> 6) | (yh << 26));
		const th = ((yh >>> 19) | (yl << 13)) ^ ((yl >>> 29) | (yh << 3)) ^ (yh >>> 6);
		const low = (words[i - 31]! >>> 0) + (sl >>> 0) + (words[i - 13]! >>> 0) + (tl >>> 0);
		words[i + 1] = low;
		words[i] = words[i - 32]! + sh + words[i - 14]! + th + Math.floor(low / 0x1_0000_0000);
	}
	const v = wide;
	v.set(state);
	for (let i = 0; i < 160; i += 2) {
		// Instead of moving the eight numbers, the place of the first one moves.
		const at = (160 - i) & 15;
		const eh = v[(at + 8) & 15]!;
		const el = v[(at + 9) & 15]!;
		const fh = v[(at + 10) & 15]!;
		const fl = v[(at + 11) & 15]!;
		const gh = v[(at + 12) & 15]!;
		const gl = v[(at + 13) & 15]!;
		const sh = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23));
		const sl = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23));
		const firstLow =
			(v[(at + 15) & 15]! >>> 0) + (sl >>> 0) + ((gl ^ (el & (fl ^ gl))) >>> 0) + (SHA2_CONSTANTS[i + 1]! >>> 0) + (words[i + 1]! >>> 0);
		const firstHigh =
			(v[(at + 14) & 15]! + sh + (gh ^ (eh & (fh ^ gh))) + SHA2_CONSTANTS[i]! + words[i]! + Math.floor(firstLow / 0x1_0000_0000)) | 0;
		const ah = v[at]!;
		const al = v[at + 1]!;
		const bh = v[(at + 2) & 15]!;
		const bl = v[(at + 3) & 15]!;
		const ch = v[(at + 4) & 15]!;
		const cl = v[(at + 5) & 15]!;
		const th = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25));
		const tl = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25));
		const low = (firstLow >>> 0) + (tl >>> 0) + (((al & bl) | (cl & (al | bl))) >>> 0);
		const dLow = (v[(at + 7) & 15]! >>> 0) + (firstLow >>> 0);
		v[(at + 7) & 15] = dLow;
		v[(at + 6) & 15] = v[(at + 6) & 15]! + firstHigh + Math.floor(dLow / 0x1_0000_0000);
		v[(at + 15) & 15] = low;
		v[(at + 14) & 15] = firstHigh + th + ((ah & bh) | (ch & (ah | bh))) + Math.floor(low / 0x1_0000_0000);
	}
	for (let i = 0; i < 16; i += 2) {
		const low = (state[i + 1]! >>> 0) + (v[i + 1]! >>> 0);
		state[i + 1] = low;
		state[i] = state[i]! + v[i]! + Math.floor(low / 0x1_0000_0000);
	}
}

export const sha512 = makeDigest({
	name: "sha512",
	size: 64,
	blockSize: 128,
	littleEndian: false,
	start: SHA2_START.slice(0, 16),
	mix: mixSha512,
});

export const sha384 = makeDigest({
	name: "sha384",
	size: 48,
	blockSize: 128,
	littleEndian: false,
	start: SHA2_START.slice(16),
	mix: mixSha512,
});

/** The digest of all bytes. */
export function digest(kind: Digest, bytes: Uint8Array): Uint8Array {
	const out = new Uint8Array(kind.size);
	kind.into(bytes, 0, bytes.length, out, 0);
	return out;
}

/** The digest of a text together with a key (RFC 2104). */
export function hmac(kind: Digest, key: Uint8Array, bytes: Uint8Array): Uint8Array {
	const { size, blockSize } = kind;
	const inner = new Uint8Array(blockSize + bytes.length);
	inner.set(key.length > blockSize ? digest(kind, key) : key);
	const outer = new Uint8Array(blockSize + size);
	for (let i = 0; i < blockSize; i++) {
		outer[i] = inner[i]! ^ 0x5c;
		inner[i]! ^= 0x36;
	}
	inner.set(bytes, blockSize);
	kind.into(inner, 0, inner.length, outer, blockSize);
	return digest(kind, outer);
}
