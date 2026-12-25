/** FarmHash: `Fingerprint64`, which is the same everywhere, and `Hash64` as it comes out on machines with SSE 4.2. */
import { carry, type HashInto, high, mul, mulHigh, rotr, viewOf, xorShift } from "./words.ts";

/*
 * The numbers of the computation are held in registers, pairs of words in one array, and the functions below work on register numbers.
 * That is slower than local variables but much shorter.
 */
const r = new Int32Array(64);
const A = 0;
const B = 2;
const C = 4;
const D = 6;
const U = 8;
const V = 10;
const W = 12;
const X = 14;
const Y = 16;
const Z = 18;
const V2 = 20;
const W2 = 22;
const MUL = 24;
const H0 = 26;
const H1 = 28;
const T = 30;
const S = 32;
/** The constants of the hash, also as registers. */
const K0 = 40;
const K1 = 42;
const K2 = 44;
r.set([0x97cb3127, 0xc3a5c85c, 0xbe98f273, 0xb492b66f, 0x2f90404f, 0x9ae16a3b], K0);

function set(to: number, low: number, top = 0): void {
	r[to] = low;
	r[to + 1] = top;
}

function copy(to: number, from: number): void {
	r[to] = r[from]!;
	r[to + 1] = r[from + 1]!;
}

function swap(a: number, b: number): void {
	const low = r[a]!;
	const top = r[a + 1]!;
	copy(a, b);
	set(b, low, top);
}

function plusWords(to: number, low: number, top: number): void {
	const sum = (r[to]! + low) | 0;
	r[to] = sum;
	r[to + 1] = r[to + 1]! + top + carry(sum, low);
}

function plus(to: number, from: number): void {
	plusWords(to, r[from]!, r[from + 1]!);
}

function minus(to: number, from: number): void {
	const low = r[to]!;
	r[to + 1] = r[to + 1]! - r[from + 1]! - carry(low, r[from]!);
	r[to] = low - r[from]!;
}

function xor(to: number, from: number): void {
	r[to]! ^= r[from]!;
	r[to + 1]! ^= r[from + 1]!;
}

function times(to: number, by: number): void {
	const low = r[to]!;
	const other = r[by]!;
	r[to + 1] = mulHigh(low, other) + Math.imul(low, r[by + 1]!) + Math.imul(r[to + 1]!, other);
	r[to] = Math.imul(low, other);
}

/** `x * 9` */
function nine(to: number): void {
	const low = r[to]!;
	r[to + 1] = Math.imul(r[to + 1]!, 9) + mulHigh(low, 9);
	r[to] = Math.imul(low, 9);
}

function turn(to: number, bits: number): void {
	r[to] = rotr(r[to]!, r[to + 1]!, bits);
	r[to + 1] = high;
}

function mixDown(to: number, bits = 47): void {
	r[to] = xorShift(r[to]!, r[to + 1]!, bits);
	r[to + 1] = high;
}

let view: DataView;

function load(to: number, p: number): void {
	r[to] = view.getInt32(p, true);
	r[to + 1] = view.getInt32(p + 4, true);
}

function plusAt(to: number, p: number): void {
	plusWords(to, view.getInt32(p, true), view.getInt32(p + 4, true));
}

/** Joins the registers `u` and `v` with the multiplier `by`; the result goes to `u`. */
function join(u: number, v: number, by: number): void {
	xor(u, v);
	times(u, by);
	mixDown(u);
	xor(u, v);
	times(u, by);
	mixDown(u);
	times(u, by);
}

/** Up to 16 bytes, to `A`. */
function hash0to16(start: number, length: number): void {
	if (length >= 8) {
		copy(MUL, K2);
		plusWords(MUL, length * 2, 0);
		copy(D, K2);
		plusAt(D, start);
		load(B, start + length - 8);
		copy(A, B);
		turn(A, 37);
		times(A, MUL);
		plus(A, D);
		turn(D, 25);
		plus(D, B);
		times(D, MUL);
		join(A, D, MUL);
	} else if (length >= 4) {
		copy(MUL, K2);
		plusWords(MUL, length * 2, 0);
		const word = view.getInt32(start, true);
		set(A, word << 3, word >>> 29);
		plusWords(A, length, 0);
		set(B, view.getInt32(start + length - 4, true));
		join(A, B, MUL);
	} else if (length > 0) {
		set(A, view.getUint8(start) + (view.getUint8(start + (length >> 1)) << 8));
		set(B, length + (view.getUint8(start + length - 1) << 2));
		times(A, K2);
		times(B, K0);
		xor(A, B);
		mixDown(A);
		times(A, K2);
	} else copy(A, K2);
}

/** Mixes the first 16 and the last 16 of the bytes to the pair `U`, `V`; `A` and `B` keep numbers for the next step. */
function ends(start: number, length: number, by: number): void {
	load(A, start);
	times(A, K1);
	load(B, start + 8);
	load(C, start + length - 8);
	times(C, by);
	copy(U, A);
	plus(U, B);
	turn(U, 43);
	copy(T, C);
	turn(T, 30);
	plus(U, T);
	load(T, start + length - 16);
	times(T, K2);
	plus(U, T);
	copy(V, B);
	plus(V, K2);
	turn(V, 18);
	plus(V, A);
	plus(V, C);
}

function hash17to32(start: number, length: number): void {
	copy(MUL, K2);
	plusWords(MUL, length * 2, 0);
	ends(start, length, MUL);
	join(U, V, MUL);
	copy(A, U);
}

function hash33to64(start: number, length: number): void {
	const end = start + length;
	copy(MUL, K2);
	plusWords(MUL, length * 2, 0);
	load(A, start);
	times(A, K2);
	load(B, start + 8);
	load(C, end - 8);
	times(C, MUL);
	load(D, end - 16);
	times(D, K2);
	copy(Y, A);
	plus(Y, B);
	turn(Y, 43);
	copy(T, C);
	turn(T, 30);
	plus(Y, T);
	plus(Y, D);
	copy(V, B);
	plus(V, K2);
	turn(V, 18);
	plus(V, A);
	plus(V, C);
	copy(Z, Y);
	join(Z, V, MUL);
	load(X, start + 16);
	times(X, MUL);
	load(W, start + 24);
	plusAt(Y, end - 32);
	times(Y, MUL);
	plusAt(Z, end - 24);
	times(Z, MUL);
	copy(U, X);
	plus(U, W);
	turn(U, 43);
	copy(T, Y);
	turn(T, 30);
	plus(U, T);
	plus(U, Z);
	copy(V, W);
	plus(V, A);
	turn(V, 18);
	plus(V, X);
	plus(V, Y);
	join(U, V, MUL);
	copy(A, U);
}

/** Mixes 32 bytes and the seeds in `first` and `second`, and leaves two numbers there. */
function weakHash32(p: number, first: number, second: number): void {
	plusAt(first, p);
	plus(second, first);
	plusAt(second, p + 24);
	turn(second, 21);
	copy(T, first);
	plusAt(first, p + 8);
	plusAt(first, p + 16);
	copy(S, first);
	turn(S, 44);
	plus(second, S);
	plusAt(first, p + 24);
	plus(second, T);
}

/** One round over 64 bytes, as CityHash has it. */
function round(p: number, by: number, last: boolean): void {
	plus(X, Y);
	plus(X, V);
	plusAt(X, p + 8);
	turn(X, 37);
	times(X, by);
	plus(Y, V2);
	plusAt(Y, p + 48);
	turn(Y, 42);
	times(Y, by);
	copy(S, W2);
	copy(T, V);
	if (last) {
		nine(S);
		nine(T);
	}
	xor(X, S);
	plus(Y, T);
	plusAt(Y, p + 40);
	plus(Z, W);
	turn(Z, 33);
	times(Z, by);
	finishRound(p, by);
}

function finishRound(p: number, by: number): void {
	times(V2, by);
	copy(V, V2);
	copy(V2, X);
	plus(V2, W);
	weakHash32(p, V, V2);
	copy(W, Z);
	plus(W, W2);
	copy(W2, Y);
	plusAt(W2, p + 16);
	weakHash32(p + 32, W, W2);
}

/** `Fingerprint64` of more than 64 bytes. */
function hashLong(start: number, length: number): void {
	const last = start + ((length - 1) & ~63);
	set(X, 81);
	copy(Y, X);
	times(Y, K1);
	plusWords(Y, 113, 0);
	copy(Z, Y);
	times(Z, K2);
	plusWords(Z, 113, 0);
	mixDown(Z);
	times(Z, K2);
	times(X, K2);
	plusAt(X, start);
	set(V, 0);
	set(V2, 0);
	set(W, 0);
	set(W2, 0);
	for (let p = start; p < last; p += 64) {
		round(p, K1, false);
		swap(Z, X);
	}
	copy(MUL, K1);
	plusWords(MUL, (r[Z]! & 0xff) << 1, 0);
	plusWords(W, (length - 1) & 63, 0);
	plus(V, W);
	plus(W, V);
	round(start + length - 64, MUL, true);
	swap(Z, X);
	join(V, W, MUL);
	mixDown(Y);
	times(Y, K0);
	plus(V, Y);
	plus(V, Z);
	join(V2, W2, MUL);
	plus(V2, X);
	join(V, V2, MUL);
	copy(A, V);
}

function hash33to64Fast(start: number, length: number): void {
	copy(MUL, K2);
	plusWords(MUL, -30, -1);
	fold32(start, H0);
	plusWords(MUL, 2 * length, 0);
	fold32(start + length - 32, H1);
	times(H1, MUL);
	plus(H1, H0);
	times(H1, MUL);
	copy(A, H1);
}

/** Hashes 32 bytes with the multiplier `MUL`, and with seeds for the last part of a text. */
function fold32(start: number, to: number, seeded = false): void {
	ends(start, 32, MUL);
	if (seeded) {
		plus(U, H0);
		plus(V, H1);
	}
	xor(U, V);
	times(U, MUL);
	mixDown(U);
	xor(U, V);
	times(U, MUL);
	mixDown(U);
	copy(to, U);
}

function hash65to96(start: number, length: number): void {
	copy(MUL, K2);
	plusWords(MUL, -114, -1);
	fold32(start, H0);
	plusWords(MUL, 2 * length, 0);
	fold32(start + 32, H1);
	fold32(start + length - 32, X, true);
	nine(X);
	plusWords(X, (r[H0]! >>> 17) | (r[H0 + 1]! << 15), r[H0 + 1]! >>> 17);
	plusWords(X, (r[H1]! >>> 21) | (r[H1 + 1]! << 11), r[H1 + 1]! >>> 21);
	times(X, MUL);
	copy(A, X);
}

/** `Hash64` of 257 to 511 bytes. */
function hashMiddle(start: number, length: number): void {
	const last = start + ((length - 1) & ~63);
	set(X, 81);
	set(Y, 113);
	copy(Z, Y);
	times(Z, K2);
	mixDown(Z);
	times(Z, K2);
	copy(V, X);
	set(V2, 0);
	set(W, 0);
	set(W2, 0);
	copy(U, X);
	minus(U, Z);
	times(X, K2);
	copy(MUL, K2);
	plusWords(MUL, r[U]! & 0x82, 0);
	for (let p = start; p < last; p += 64) {
		plusAt(X, p);
		plusAt(X, p + 8);
		plusAt(Y, p + 16);
		plusAt(Z, p + 24);
		plusAt(V, p + 32);
		plusAt(V2, p + 40);
		plusAt(V2, p + 8);
		plusAt(W, p + 48);
		plusAt(W2, p + 56);

		turn(X, 26);
		nine(X);
		turn(Y, 29);
		times(Z, MUL);
		turn(V, 33);
		turn(V2, 30);
		xor(W, X);
		nine(W);
		turn(Z, 32);
		plus(Z, W2);
		plus(W2, Z);
		nine(Z);
		swap(U, Y);

		plusAt(Z, p);
		plusAt(Z, p + 48);
		plusAt(V, p + 16);
		plusAt(V2, p + 24);
		plusAt(W, p + 32);
		plusAt(W2, p + 40);
		plusAt(W2, p + 48);
		plusAt(X, p + 8);
		plusAt(Y, p + 56);

		plus(Y, V);
		copy(T, X);
		minus(T, Y);
		plus(V, T);
		plus(V2, W);
		plus(W, V2);
		plus(W2, T);
		plus(X, W2);
		turn(W2, 34);
		swap(U, Z);
	}
	const p = start + length - 64;
	nine(U);
	turn(V2, 28);
	turn(V, 20);
	plusWords(W, (length - 1) & 63, 0);
	plus(U, Y);
	plus(Y, U);
	copy(T, Y);
	minus(T, X);
	copy(X, T);
	plus(X, V);
	plusAt(X, p + 8);
	turn(X, 37);
	times(X, MUL);
	xor(Y, V2);
	load(T, p + 48);
	xor(Y, T);
	turn(Y, 42);
	times(Y, MUL);
	copy(T, W2);
	nine(T);
	xor(X, T);
	plus(Y, V);
	plusAt(Y, p + 40);
	plus(Z, W);
	turn(Z, 33);
	times(Z, MUL);
	finishRound(p, MUL);
	plus(V, X);
	xor(W, Y);
	join(V, W, MUL);
	plus(V, Z);
	minus(V, U);
	plus(V2, Y);
	plus(W2, Z);
	joinTurned(V2, W2, 30);
	xor(V2, X);
	joinTurned(V, V2, 31);
	copy(A, V);
}

function joinTurned(u: number, v: number, bits: number): void {
	xor(u, v);
	times(u, K2);
	mixDown(u);
	xor(u, v);
	times(u, K2);
	turn(u, bits);
	times(u, K2);
}

/** Registers of 128 bits for texts from 512 bytes: `d0` to `d11`, then the data. */
const wide = new Int32Array(13 * 4);
const wideBytes = new Uint8Array(wide.buffer);
const DATA = 12;
const shuffled = new Uint8Array(16);
const shuffle = [1, 3, 7, 0, 13, 14, 2, 12, 9, 6, 15, 8, 5, 10, 11, 4];
const multiplier = [0xcc9e2d51 | 0, 0x343e33ed, 0x4554fa03, 0xbdd63339 | 0];

/**
 * The steps for each 256 bytes, in 16 parts with 16 bytes of data each. A step is a letter and the numbers of registers in base 16, with `c` for the
 * data: `a` adds two numbers of 64 bits, `x` is xor, `s` shuffles bytes, `m` multiplies words, `w` swaps two registers.
 */
const steps = [
	"a0c s1 x20 x4c x41 w06",
	"a5c s6 s8 x75 x0c x06 w5b",
	"a1c s2 s4 x5c x52 wa4",
	"a6c s7 s0 x86 x1c a17",
	"a2c s5 a42 x6c x6b w82",
	"x7c s8 s1 a07 a2c a28 w17",
	"s4 s6 m8 x5b x7c a74 w60",
	"a8c s0 s2 x18 xac xa0 wb5",
	"a4c s5 s7 a64 x8c x85 w4a",
	"a0c s1 a20 x4c x41",
	"a5c s6 s8 x75 x0c x06 w28",
	"a1c s2 s4 m5 x5c x52 w71",
	"a6c s7 s0 a86 x1c x17 w06",
	"a2c s5 x42 x6c x69 w5b",
	"a7c s8 s1 x07 x2c x28 wa4",
	"a3c s4 s6 m7 a53 x7c x74 w39",
].map((part) =>
	Uint8Array.from(
		part
			.split(" ")
			.flatMap((step) => ["axsmw".indexOf(step[0]!), Number.parseInt(step[1]!, 16) * 4, step[2] ? Number.parseInt(step[2], 16) * 4 : 0]),
	),
);

function wideStep(kind: number, a: number, b: number): void {
	switch (kind) {
		case 0:
			for (let i = 0; i < 4; i += 2) {
				const low = wide[b + i]!;
				const sum = (wide[a + i]! + low) | 0;
				wide[a + i] = sum;
				wide[a + i + 1] = wide[a + i + 1]! + wide[b + i + 1]! + carry(sum, low);
			}
			return;
		case 1:
			for (let i = 0; i < 4; i++) wide[a + i]! ^= wide[b + i]!;
			return;
		case 2:
			for (let i = 0; i < 16; i++) shuffled[i] = wideBytes[4 * a + shuffle[i]!]!;
			wideBytes.set(shuffled, 4 * a);
			return;
		case 3:
			for (let i = 0; i < 4; i++) wide[a + i] = Math.imul(wide[a + i]!, multiplier[i]!);
			return;
		default:
			for (let i = 0; i < 4; i++) {
				const word = wide[a + i]!;
				wide[a + i] = wide[b + i]!;
				wide[b + i] = word;
			}
	}
}

/** `Hash64` of 512 bytes and more. */
function hashVeryLong(start: number, length: number): void {
	const d = (index: number, ...words: number[]): void => wide.set(words, 4 * index);
	const step = (kind: string, a: number, b = 0): void => wideStep("axsmw".indexOf(kind), 4 * a, 4 * b);
	const assign = (to: number, from: number): unknown => wide.copyWithin(4 * to, 4 * from, 4 * from + 4);
	// The seeds are K2 and K1.
	copy(A, K2);
	plusWords(A, 113, 0);
	copy(B, K1);
	plusWords(B, 9, 0);
	times(A, B);
	copy(C, K2);
	turn(C, 23);
	plusWords(C, 27, 0);
	copy(B, K1);
	turn(B, 30);
	plusWords(B, 111, 0);
	times(C, B);
	d(0, r[K2]!, r[K2 + 1]!, 0, 0);
	d(1, r[K1]!, r[K1 + 1]!, 0, 0);
	assign(2, 0);
	step("s", 2);
	assign(3, 1);
	step("s", 3);
	assign(4, 0);
	step("x", 4, 1);
	assign(5, 1);
	step("x", 5, 2);
	assign(6, 2);
	step("x", 6, 4);
	wide.fill(r[A + 1]!, 28, 32);
	assign(8, 2);
	step("m", 8);
	wide.fill(r[C + 1]!, 36, 40);
	wide.fill(r[C]!, 40, 44);
	wide.fill(r[A]!, 44, 48);
	step("a", 11, 2);

	const end = start + (length & ~255);
	for (let p = start; p < end; ) {
		for (const part of steps) {
			for (let i = 0; i < 4; i++) wide[4 * DATA + i] = view.getInt32(p + 4 * i, true);
			for (let i = 0; i < part.length; i += 3) wideStep(part[i]!, part[i + 1]!, part[i + 2]!);
			p += 16;
		}
	}

	step("m", 6);
	d(DATA, length, 0, 0, 0);
	step("a", 6, DATA);
	const rest = length & 255;
	if (rest !== 0) {
		d(DATA, wide[33]!, wide[34]!, wide[35]!, wide[32]!);
		step("a", 7, DATA);
		step("m", 8);
		hashFast(end, rest);
		d(DATA, r[A]!, r[A + 1]!, 0, 0);
		step("a", 8, DATA);
	}
	for (const index of [0, 3, 9, 1]) {
		step("m", index);
		step("s", index);
		step("m", index);
	}
	step("a", 0, 11);
	step("x", 3, 7);
	step("a", 9, 8);
	step("a", 1, 10);
	step("a", 4, 3);
	step("a", 5, 9);
	step("x", 6, 1);
	step("a", 2, 0);
	const result = new DataView(new ArrayBuffer(128));
	[0, 3, 9, 1, 4, 5, 6, 2].forEach((index, place) => {
		for (let i = 0; i < 4; i++) result.setInt32(16 * place + 4 * i, wide[4 * index + i]!, true);
	});
	view = result;
	hashFast(0, 128);
}

function hashFast(start: number, length: number): void {
	if (length <= 16) hash0to16(start, length);
	else if (length <= 32) hash17to32(start, length);
	else if (length <= 64) hash33to64Fast(start, length);
	else if (length <= 96) hash65to96(start, length);
	else if (length <= 256) hashLong(start, length);
	else if (length < 512) hashMiddle(start, length);
	else hashVeryLong(start, length);
}

/** `farm_hash64` */
export const farmHash64Into: HashInto = (bytes, start, end, out, at) => {
	view = viewOf(bytes);
	hashFast(start, end - start);
	out[at] = r[A]!;
	out[at + 1] = r[A + 1]!;
};

/** `farm_fingerprint64` */
export const farmFingerprint64Into: HashInto = (bytes, start, end, out, at) => {
	const length = end - start;
	view = viewOf(bytes);
	if (length <= 16) hash0to16(start, length);
	else if (length <= 32) hash17to32(start, length);
	else if (length <= 64) hash33to64(start, length);
	else hashLong(start, length);
	out[at] = r[A]!;
	out[at + 1] = r[A + 1]!;
};

const F0L = 0xeb382d69 | 0;
const F0H = 0x9ddfea08 | 0;

/** `Fingerprint` of two numbers, which joins the fingerprints of several values. The high word is left in `high` of words.ts. */
export function farmJoin(ul: number, uh: number, vl: number, vh: number): number {
	let l = mul(ul ^ vl, uh ^ vh, F0L, F0H);
	l = xorShift(l, high, 47);
	l = mul(vl ^ l, vh ^ high, F0L, F0H);
	l = xorShift(l, high, 44);
	l = mul(l, high, F0L, F0H);
	l = xorShift(l, high, 41);
	return mul(l, high, F0L, F0H);
}
