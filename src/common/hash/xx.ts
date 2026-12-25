/** xxHash: the 32-bit and 64-bit versions, also in parts, and XXH3 with 64 bits. The seed is always 0. */
import { add, carry, type HashInto, high, mul, mulFold, mulHigh, rotr, viewOf, xorShift } from "./words.ts";

const A1 = 0x9e3779b1 | 0;
const A2 = 0x85ebca77 | 0;
const A3 = 0xc2b2ae3d | 0;
const A4 = 0x27d4eb2f;
const A5 = 0x165667b1;

/** Keeps the bytes that do not fill a stripe yet. */
class Stripes {
	readonly rest: Uint8Array;
	readonly restView: DataView;
	filled = 0;
	/** Number of all bytes so far. */
	total = 0;

	constructor(size: number) {
		this.rest = new Uint8Array(size);
		this.restView = new DataView(this.rest.buffer);
	}

	/** Gives whole stripes to `mix` and keeps the bytes behind them. */
	update(bytes: Uint8Array, start: number, end: number, mix: (view: DataView, start: number, end: number) => void): void {
		const size = this.rest.length;
		this.total += end - start;
		if (this.filled > 0) {
			const taken = Math.min(size - this.filled, end - start);
			this.rest.set(bytes.subarray(start, start + taken), this.filled);
			this.filled += taken;
			start += taken;
			if (this.filled < size) return;
			mix(this.restView, 0, size);
			this.filled = 0;
		}
		const whole = end - ((end - start) % size);
		if (whole > start) mix(viewOf(bytes), start, whole);
		for (let i = whole; i < end; i++) this.rest[this.filled++] = bytes[i]!;
	}
}

export class XxHash32 {
	readonly #lanes = new Int32Array(4);
	readonly #stripes = new Stripes(16);
	readonly #mix = (view: DataView, start: number, end: number): void => mixStripes32(this.#lanes, view, start, end);

	constructor() {
		this.reset();
	}

	reset(): this {
		this.#lanes.set([A1 + A2, A2, 0, -A1]);
		this.#stripes.filled = 0;
		this.#stripes.total = 0;
		return this;
	}

	update(bytes: Uint8Array, start = 0, end: number = bytes.length): void {
		this.#stripes.update(bytes, start, end, this.#mix);
	}

	/** The hash of all bytes so far. */
	get(): number {
		const { restView: view, filled, total } = this.#stripes;
		const [a, b, c, d] = this.#lanes as unknown as [number, number, number, number];
		let h = total < 16 ? A5 : ((a << 1) | (a >>> 31)) + ((b << 7) | (b >>> 25)) + ((c << 12) | (c >>> 20)) + ((d << 18) | (d >>> 14));
		h = (h + total) | 0;
		let p = 0;
		for (; p + 4 <= filled; p += 4) {
			h = (h + Math.imul(view.getInt32(p, true), A3)) | 0;
			h = Math.imul((h << 17) | (h >>> 15), A4);
		}
		for (; p < filled; p++) {
			h = (h + Math.imul(view.getUint8(p), A5)) | 0;
			h = Math.imul((h << 11) | (h >>> 21), A1);
		}
		h = Math.imul(h ^ (h >>> 15), A2);
		h = Math.imul(h ^ (h >>> 13), A3);
		return (h ^ (h >>> 16)) >>> 0;
	}
}

/** The four lanes do not depend on each other, so they are done one after the other. */
function mixStripes32(lanes: Int32Array, view: DataView, start: number, end: number): void {
	for (let lane = 0; lane < 4; lane++) {
		let v = lanes[lane]!;
		for (let p = start + 4 * lane; p < end; p += 16) {
			v = (v + Math.imul(view.getInt32(p, true), A2)) | 0;
			v = Math.imul((v << 13) | (v >>> 19), A1);
		}
		lanes[lane] = v;
	}
}

const P1L = 0x85ebca87 | 0;
const P1H = 0x9e3779b1 | 0;
const P2L = 0x27d4eb4f;
const P2H = 0xc2b2ae3d | 0;
const P3L = 0x9e3779f9 | 0;
const P3H = 0x165667b1;
const P4L = 0xc2b2ae63 | 0;
const P4H = 0x85ebca77 | 0;
const P5L = 0x165667c5;
const P5H = 0x27d4eb2f;

export class XxHash64 {
	readonly #lanes = new Int32Array(8);
	readonly #stripes = new Stripes(32);
	readonly #mix = (view: DataView, start: number, end: number): void => mixStripes64(this.#lanes, view, start, end);

	constructor() {
		this.reset();
	}

	reset(): this {
		this.#lanes.set([0xadc0b5d6 | 0, 0x60ea27ee, P2L, P2H, 0, 0, -P1L, ~P1H]);
		this.#stripes.filled = 0;
		this.#stripes.total = 0;
		return this;
	}

	update(bytes: Uint8Array, start = 0, end: number = bytes.length): void {
		this.#stripes.update(bytes, start, end, this.#mix);
	}

	/** The hash of all bytes so far, as low and high word. */
	finish(out: Int32Array, at: number): void {
		const { restView: view, filled, total } = this.#stripes;
		let l = P5L;
		let h = P5H;
		if (total >= 32) {
			const lanes = this.#lanes;
			l = 0;
			h = 0;
			for (let i = 0; i < 4; i++) {
				const turned = rotr(lanes[2 * i]!, lanes[2 * i + 1]!, [63, 57, 52, 46][i]!);
				l = add(l, h, turned, high);
				h = high;
			}
			for (let i = 0; i < 4; i++) {
				l ^= round(0, 0, lanes[2 * i]!, lanes[2 * i + 1]!);
				l = mul(l, h ^ high, P1L, P1H);
				l = add(l, high, P4L, P4H);
				h = high;
			}
		}
		l = add(l, h, total | 0, Math.floor(total / 0x1_0000_0000));
		h = high;
		let p = 0;
		for (; p + 8 <= filled; p += 8) {
			l ^= round(0, 0, view.getInt32(p, true), view.getInt32(p + 4, true));
			l = rotr(l, h ^ high, 37);
			l = mul(l, high, P1L, P1H);
			l = add(l, high, P4L, P4H);
			h = high;
		}
		if (p + 4 <= filled) {
			l ^= mul(view.getInt32(p, true), 0, P1L, P1H);
			l = rotr(l, h ^ high, 41);
			l = mul(l, high, P2L, P2H);
			l = add(l, high, P3L, P3H);
			h = high;
			p += 4;
		}
		for (; p < filled; p++) {
			l ^= mul(view.getUint8(p), 0, P5L, P5H);
			l = rotr(l, h ^ high, 53);
			l = mul(l, high, P1L, P1H);
			h = high;
		}
		out[at] = avalanche(l, h);
		out[at + 1] = high;
	}
}

function avalanche(l: number, h: number): number {
	l = xorShift(l, h, 33);
	l = mul(l, high, P2L, P2H);
	l = xorShift(l, high, 29);
	l = mul(l, high, P3L, P3H);
	return xorShift(l, high, 32);
}

/** Adds one 64-bit number to a lane. */
function round(l: number, h: number, xl: number, xh: number): number {
	xl = mul(xl, xh, P2L, P2H);
	l = add(l, h, xl, high);
	l = rotr(l, high, 33);
	return mul(l, high, P1L, P1H);
}

/** {@link round} over many stripes, one lane after the other. */
function mixStripes64(lanes: Int32Array, view: DataView, start: number, end: number): void {
	for (let lane = 0; lane < 4; lane++) {
		let l = lanes[2 * lane]!;
		let h = lanes[2 * lane + 1]!;
		for (let p = start + 8 * lane; p < end; p += 32) {
			const xl = view.getInt32(p, true);
			const yl = Math.imul(xl, P2L);
			const yh = mulHigh(xl, P2L) + Math.imul(xl, P2H) + Math.imul(view.getInt32(p + 4, true), P2L);
			const sl = (l + yl) | 0;
			const sh = (h + yh + carry(sl, yl)) | 0;
			const tl = (sl << 31) | (sh >>> 1);
			const th = (sh << 31) | (sl >>> 1);
			l = Math.imul(tl, P1L);
			h = (mulHigh(tl, P1L) + Math.imul(tl, P1H) + Math.imul(th, P1L)) | 0;
		}
		lanes[2 * lane] = l;
		lanes[2 * lane + 1] = h;
	}
}

const state32 = new XxHash32();
const state64 = new XxHash64();

export function xxHash32(bytes: Uint8Array, start = 0, end: number = bytes.length): number {
	state32.reset().update(bytes, start, end);
	return state32.get();
}

export const xxHash64Into: HashInto = (bytes, start, end, out, at) => {
	state64.reset().update(bytes, start, end);
	state64.finish(out, at);
};

/** The default secret of XXH3, as 32-bit words. */
const secretWords = [
	0x396cfeb8, 0xbe4ba423, 0x2c81017c, 0x1cad21f7, 0xe96dd4de, 0xdb979083, 0xa4a44072, 0x1f67b3b7, 0x4ee679cb, 0x78e5c0cc, 0x7dd05a82,
	0x2172ffcc, 0x744608b8, 0x8e2443f7, 0xe69035e0, 0x4c263a81, 0xbb52283c, 0xcb00c391, 0x8b65d088, 0xa32e531b, 0x97486471, 0x4ef90da2,
	0x46ef1938, 0xd8acdea9, 0x3f76faa8, 0x3f349ce3, 0xc7bbdcf9, 0x1d4f0bc7, 0x4be0518a, 0x3159b4cd, 0xc97e9fc8, 0x647378d9, 0x83acc5ea,
	0xc3ebd334, 0xffa081c5, 0xeb6313fa, 0x51dd0d17, 0x49daf0b7, 0x265516d3, 0x9e68d429, 0x58be162b, 0xfca1477d, 0xd1b8f88f, 0xce31d07a,
	0x8f3acb45, 0x28041695, 0xcafbd7af, 0x7e404bbb,
];
const secret = new DataView(new ArrayBuffer(192));
for (let i = 0; i < secretWords.length; i++) secret.setUint32(4 * i, secretWords[i]!, true);

const M1L = 0x9e3779f9 | 0;
const M1H = 0x16566791;
const M2L = 0x1e98df25;
const M2H = 0x9fb21c65 | 0;

function avalanche3(l: number, h: number): number {
	l = xorShift(l, h, 37);
	l = mul(l, high, M1L, M1H);
	return xorShift(l, high, 32);
}

/** 16 bytes at `p` with the secret at `s`. */
function mix16(view: DataView, p: number, s: number): number {
	return mulFold(
		view.getInt32(p, true) ^ secret.getInt32(s, true),
		view.getInt32(p + 4, true) ^ secret.getInt32(s + 4, true),
		view.getInt32(p + 8, true) ^ secret.getInt32(s + 8, true),
		view.getInt32(p + 12, true) ^ secret.getInt32(s + 12, true),
	);
}

function swapBytes(word: number): number {
	return (word << 24) | ((word & 0xff00) << 8) | ((word >>> 8) & 0xff00) | (word >>> 24);
}

function xxh3Short(view: DataView, start: number, end: number): number {
	const length = end - start;
	if (length > 8) {
		// The words of the secret at 24 to 55, mixed with each other.
		const al = view.getInt32(start, true) ^ secret.getInt32(24, true) ^ secret.getInt32(32, true);
		const ah = view.getInt32(start + 4, true) ^ secret.getInt32(28, true) ^ secret.getInt32(36, true);
		const bl = view.getInt32(end - 8, true) ^ secret.getInt32(40, true) ^ secret.getInt32(48, true);
		const bh = view.getInt32(end - 4, true) ^ secret.getInt32(44, true) ^ secret.getInt32(52, true);
		let l = mulFold(al, ah, bl, bh);
		l = add(l, high, bl, bh);
		l = add(l, high, swapBytes(ah), swapBytes(al));
		l = add(l, high, length, 0);
		return avalanche3(l, high);
	}
	if (length >= 4) {
		let l = view.getInt32(end - 4, true) ^ secret.getInt32(8, true) ^ secret.getInt32(16, true);
		let h = view.getInt32(start, true) ^ secret.getInt32(12, true) ^ secret.getInt32(20, true);
		const al = rotr(l, h, 15);
		const ah = high;
		const bl = rotr(l, h, 40);
		l = mul(l ^ al ^ bl, h ^ ah ^ high, M2L, M2H);
		h = high;
		const sl = add(h >>> 3, 0, length, 0);
		l = mul(l ^ sl, h ^ high, M2L, M2H);
		return xorShift(l, high, 28);
	}
	if (length === 0) {
		return avalanche(secret.getInt32(56, true) ^ secret.getInt32(64, true), secret.getInt32(60, true) ^ secret.getInt32(68, true));
	}
	const first = view.getUint8(start);
	const middle = view.getUint8(start + (length >> 1));
	const last = view.getUint8(end - 1);
	const word = (first << 16) | (middle << 24) | last | (length << 8);
	return avalanche(word ^ secret.getInt32(0, true) ^ secret.getInt32(4, true), 0);
}

function xxh3Middle(view: DataView, start: number, end: number): number {
	const length = end - start;
	let l = mul(length, 0, P1L, P1H);
	let h = high;
	if (length <= 128) {
		for (let i = (length - 1) >> 5; i >= 0; i--) {
			l = add(l, h, mix16(view, start + 16 * i, 32 * i), high);
			h = high;
			l = add(l, h, mix16(view, end - 16 * (i + 1), 32 * i + 16), high);
			h = high;
		}
		return avalanche3(l, h);
	}
	for (let i = 0; i < 8; i++) {
		l = add(l, h, mix16(view, start + 16 * i, 16 * i), high);
		h = high;
	}
	l = avalanche3(l, h);
	h = high;
	l = add(l, h, mix16(view, end - 16, 136 - 17), high);
	h = high;
	for (let i = 8; i < length >> 4; i++) {
		l = add(l, h, mix16(view, start + 16 * i, 16 * (i - 8) + 3), high);
		h = high;
	}
	return avalanche3(l, h);
}

const accumulators = new Int32Array(16);
/** The start of the accumulators: the primes of both sizes. */
const accumulatorStart = new Int32Array([A3, 0, P1L, P1H, P2L, P2H, P3L, P3H, P4L, P4H, A2, 0, P5L, P5H, A1, 0]);

/** Adds stripes of 64 bytes; the secret moves on by 8 bytes for each. */
function accumulate(acc: Int32Array, view: DataView, start: number, count: number, secretStart: number): void {
	for (let lane = 0; lane < 8; lane++) {
		const own = 2 * lane;
		const other = 2 * (lane ^ 1);
		let l = acc[own]!;
		let h = acc[own + 1]!;
		let ol = acc[other]!;
		let oh = acc[other + 1]!;
		let p = start + 8 * lane;
		let s = secretStart + 8 * lane;
		for (let i = 0; i < count; i++) {
			const xl = view.getInt32(p, true);
			const xh = view.getInt32(p + 4, true);
			const kl = xl ^ secret.getInt32(s, true);
			const kh = xh ^ secret.getInt32(s + 4, true);
			const yl = Math.imul(kl, kh);
			l = (l + yl) | 0;
			h = (h + mulHigh(kl, kh) + carry(l, yl)) | 0;
			ol = (ol + xl) | 0;
			oh = (oh + xh + carry(ol, xl)) | 0;
			p += 64;
			s += 8;
		}
		acc[own] = l;
		acc[own + 1] = h;
		acc[other] = ol;
		acc[other + 1] = oh;
	}
}

const STRIPES_IN_BLOCK = 16;

function xxh3Long(view: DataView, start: number, end: number): number {
	const acc = accumulators;
	acc.set(accumulatorStart);
	const length = end - start;
	const blocks = Math.floor((length - 1) / 1024);
	let p = start;
	for (let i = 0; i < blocks; i++, p += 1024) {
		accumulate(acc, view, p, STRIPES_IN_BLOCK, 0);
		for (let lane = 0; lane < 8; lane++) {
			const l = xorShift(acc[2 * lane]!, acc[2 * lane + 1]!, 47);
			acc[2 * lane] = mul(l ^ secret.getInt32(128 + 8 * lane, true), high ^ secret.getInt32(132 + 8 * lane, true), A1, 0);
			acc[2 * lane + 1] = high;
		}
	}
	accumulate(acc, view, p, (end - 1 - p) >> 6, 0);
	accumulate(acc, view, end - 64, 1, 192 - 64 - 7);
	let l = mul(length, 0, P1L, P1H);
	let h = high;
	for (let i = 0; i < 4; i++) {
		const s = 11 + 16 * i;
		const mixed = mulFold(
			acc[4 * i]! ^ secret.getInt32(s, true),
			acc[4 * i + 1]! ^ secret.getInt32(s + 4, true),
			acc[4 * i + 2]! ^ secret.getInt32(s + 8, true),
			acc[4 * i + 3]! ^ secret.getInt32(s + 12, true),
		);
		l = add(l, h, mixed, high);
		h = high;
	}
	return avalanche3(l, h);
}

export const xxh3Into: HashInto = (bytes, start, end, out, at) => {
	const view = viewOf(bytes);
	const length = end - start;
	out[at] = length <= 16 ? xxh3Short(view, start, end) : length <= 240 ? xxh3Middle(view, start, end) : xxh3Long(view, start, end);
	out[at + 1] = high;
};
