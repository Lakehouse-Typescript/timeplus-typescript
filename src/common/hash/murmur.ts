/** MurmurHash 2 and 3. */
import { add, type HashInto, high, mul, rotr, viewOf, xorShift } from "./words.ts";

/** MurmurHash2 with 32 bits. */
export const murmurHash2With32 = (bytes: Uint8Array, start: number, end: number): number => seededMurmurHash2(0, bytes, start, end);

export function seededMurmurHash2(seed: number, bytes: Uint8Array, start: number, end: number): number {
	const view = viewOf(bytes);
	let h = seed ^ (end - start);
	let p = start;
	for (; p + 4 <= end; p += 4) {
		const k = Math.imul(view.getInt32(p, true), 0x5bd1e995);
		h = Math.imul(h, 0x5bd1e995) ^ Math.imul(k ^ (k >>> 24), 0x5bd1e995);
	}
	if (p < end) {
		for (let i = 0; p + i < end; i++) h ^= bytes[p + i]! << (8 * i);
		h = Math.imul(h, 0x5bd1e995);
	}
	h = Math.imul(h ^ (h >>> 13), 0x5bd1e995);
	return (h ^ (h >>> 15)) >>> 0;
}

const ML = 0x5bd1e995;
const MH = 0xc6a4a793 | 0;

/** Low word of the 1 to 8 bytes from `p`, or their high word with `p + 4`. */
function partWord(bytes: Uint8Array, p: number, end: number): number {
	let word = 0;
	for (let i = 0; i < 4 && p + i < end; i++) word |= bytes[p + i]! << (8 * i);
	return word;
}

/** MurmurHash64A, with the seed as a 32-bit number. */
export function murmurHash64A(seed: number): HashInto {
	return (bytes, start, end, out, at) => {
		const view = viewOf(bytes);
		let l = mul(end - start, 0, ML, MH) ^ seed;
		let h = high;
		let p = start;
		for (; p + 8 <= end; p += 8) {
			let k = mul(view.getInt32(p, true), view.getInt32(p + 4, true), ML, MH);
			k = xorShift(k, high, 47);
			l ^= mul(k, high, ML, MH);
			l = mul(l, h ^ high, ML, MH);
			h = high;
		}
		if (p < end) {
			l = mul(l ^ partWord(bytes, p, end), h ^ partWord(bytes, p + 4, end), ML, MH);
			h = high;
		}
		l = xorShift(l, h, 47);
		l = mul(l, high, ML, MH);
		out[at] = xorShift(l, high, 47);
		out[at + 1] = high;
	};
}

export const murmurHash2With64Into: HashInto = murmurHash64A(0);

/** The hash that GCC uses for strings. */
export const gccMurmurHashInto: HashInto = murmurHash64A(0xc70f6907 | 0);

/** MurmurHash3 with 32 bits. */
export function murmurHash3With32(bytes: Uint8Array, start: number, end: number): number {
	const view = viewOf(bytes);
	let h = 0;
	let p = start;
	for (; p + 4 <= end; p += 4) {
		h ^= mixWord(view.getInt32(p, true));
		h = (Math.imul((h << 13) | (h >>> 19), 5) + 0xe6546b64) | 0;
	}
	if (p < end) h ^= mixWord(partWord(bytes, p, end));
	h ^= end - start;
	h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
	h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
	return (h ^ (h >>> 16)) >>> 0;
}

function mixWord(k: number): number {
	k = Math.imul(k, 0xcc9e2d51);
	return Math.imul((k << 15) | (k >>> 17), 0x1b873593);
}

const C1L = 0x114253d5;
const C1H = 0x87c37b91 | 0;
const C2L = 0x2745937f;
const C2H = 0x4cf5ad43;

function finalMix(l: number, h: number): number {
	l = xorShift(l, h, 33);
	l = mul(l, high, 0xed558ccd, 0xff51afd7);
	l = xorShift(l, high, 33);
	l = mul(l, high, 0x1a85ec53, 0xc4ceb9fe);
	return xorShift(l, high, 33);
}

/** Each half of a block is multiplied, turned and multiplied again before it goes into the state. */
function mixFirst(l: number, h: number): number {
	l = mul(l, h, C1L, C1H);
	l = rotr(l, high, 33);
	return mul(l, high, C2L, C2H);
}

function mixSecond(l: number, h: number): number {
	l = mul(l, h, C2L, C2H);
	l = rotr(l, high, 31);
	return mul(l, high, C1L, C1H);
}

/** MurmurHash3 with 128 bits, the version for x64. */
export const murmurHash3With128Into: HashInto = (bytes, start, end, out, at) => {
	const view = viewOf(bytes);
	const length = end - start;
	let al = 0;
	let ah = 0;
	let bl = 0;
	let bh = 0;
	let p = start;
	for (; p + 16 <= end; p += 16) {
		al ^= mixFirst(view.getInt32(p, true), view.getInt32(p + 4, true));
		al = rotr(al, ah ^ high, 37);
		al = add(al, high, bl, bh);
		al = mul(al, high, 5, 0);
		al = add(al, high, 0x52dce729, 0);
		ah = high;
		bl ^= mixSecond(view.getInt32(p + 8, true), view.getInt32(p + 12, true));
		bl = rotr(bl, bh ^ high, 33);
		bl = add(bl, high, al, ah);
		bl = mul(bl, high, 5, 0);
		bl = add(bl, high, 0x38495ab5, 0);
		bh = high;
	}
	if (p + 8 < end) {
		bl ^= mixSecond(partWord(bytes, p + 8, end), partWord(bytes, p + 12, end));
		bh ^= high;
	}
	if (p < end) {
		al ^= mixFirst(partWord(bytes, p, end), partWord(bytes, p + 4, end));
		ah ^= high;
	}
	al = add(al ^ length, ah, bl ^ length, bh);
	ah = high;
	bl = add(bl ^ length, bh, al, ah);
	bh = high;
	al = finalMix(al, ah);
	ah = high;
	bl = finalMix(bl, bh);
	bh = high;
	al = add(al, ah, bl, bh);
	ah = high;
	out[at] = al;
	out[at + 1] = ah;
	out[at + 2] = add(bl, bh, al, ah);
	out[at + 3] = high;
};

/** MurmurHash3 with 64 bits: the halves of the 128-bit hash, mixed with xor. */
export const murmurHash3With64Into: HashInto = (bytes, start, end, out, at) => {
	murmurHash3With128Into(bytes, start, end, wide, 0);
	out[at] = wide[0]! ^ wide[2]!;
	out[at + 1] = wide[1]! ^ wide[3]!;
};
const wide = new Int32Array(4);
