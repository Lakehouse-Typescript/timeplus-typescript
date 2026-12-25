/** CityHash 1.0.2. Later versions give other results; this is the one in checksums of blocks. */
import { kernels } from "../kernels/index.ts";
import { add, carry, give, type HashInto, high, mul, mulHigh, rotr, sub, toBigInt64, toBigInt128, viewOf, xorShift } from "./words.ts";

const K0L = 0x97cb3127 | 0;
const K0H = 0xc3a5c85c | 0;
const K1L = 0xbe98f273 | 0;
const K1H = 0xb492b66f | 0;
const K2L = 0x2f90404f;
const K2H = 0x9ae16a3b | 0;
const K3L = 0x509e6557;
const K3H = 0xc949d7c7 | 0;
const M0 = 0xeb382d69 | 0;
const M1 = 0x9ddfea08 | 0;

/** Two 64-bit numbers to one; also joins the hashes of several values. The high word is left in `high` of words.ts. */
export function hash128to64(ul: number, uh: number, vl: number, vh: number): number {
	let al = ul ^ vl;
	const ah = mulHigh(al, M0) + Math.imul(al, M1) + Math.imul(uh ^ vh, M0);
	al = Math.imul(al, M0) ^ (ah >>> 15) ^ vl;
	const bh = mulHigh(al, M0) + Math.imul(al, M1) + Math.imul(ah ^ vh, M0);
	const bl = Math.imul(al, M0) ^ (bh >>> 15);
	return give(Math.imul(bl, M0), mulHigh(bl, M0) + Math.imul(bl, M1) + Math.imul(bh, M0));
}

function hash0to16(view: DataView, start: number, length: number): number {
	if (length > 8) {
		const bl = view.getInt32(start + length - 8, true);
		const bh = view.getInt32(start + length - 4, true);
		let sl = add(bl, bh, length, 0);
		sl = rotr(sl, high, length);
		const low = hash128to64(view.getInt32(start, true), view.getInt32(start + 4, true), sl, high);
		return give(low ^ bl, high ^ bh);
	}
	if (length >= 4) {
		const a = view.getInt32(start, true);
		const low = add(a << 3, a >>> 29, length, 0);
		return hash128to64(low, high, view.getInt32(start + length - 4, true), 0);
	}
	if (length > 0) {
		const y = view.getUint8(start) + (view.getUint8(start + (length >> 1)) << 8);
		const z = length + (view.getUint8(start + length - 1) << 2);
		const yl = mul(y, 0, K2L, K2H);
		const yh = high;
		let low = mul(z, 0, K3L, K3H);
		low = xorShift(low ^ yl, high ^ yh, 47);
		return mul(low, high, K2L, K2H);
	}
	return give(K2L, K2H);
}

function hash17to32(view: DataView, start: number, length: number): number {
	const end = start + length;
	const al = mul(view.getInt32(start, true), view.getInt32(start + 4, true), K1L, K1H);
	const ah = high;
	const bl = view.getInt32(start + 8, true);
	const bh = view.getInt32(start + 12, true);
	const cl = mul(view.getInt32(end - 8, true), view.getInt32(end - 4, true), K2L, K2H);
	const ch = high;
	const dl = mul(view.getInt32(end - 16, true), view.getInt32(end - 12, true), K0L, K0H);
	const dh = high;

	let ul = sub(al, ah, bl, bh);
	ul = rotr(ul, high, 43);
	let uh = high;
	const sl = rotr(cl, ch, 30);
	ul = add(ul, uh, sl, high);
	ul = add(ul, high, dl, dh);
	uh = high;

	let vl = rotr(bl ^ K3L, bh ^ K3H, 20);
	vl = add(vl, high, al, ah);
	vl = sub(vl, high, cl, ch);
	vl = add(vl, high, length, 0);
	return hash128to64(ul, uh, vl, high);
}

/** The two halves of the hash of 33 to 64 bytes work alike: 32 bytes starting with `(al, ah)` give a pair that goes to {@link pair}. */
const pair = new Int32Array(4);
function half33to64(al: number, ah: number, bl: number, bh: number, cl: number, ch: number, zl: number, zh: number, at: number): void {
	let sl = add(al, ah, zl, zh);
	sl = rotr(sl, high, 52);
	let sh = high;
	let tl = rotr(al, ah, 37);
	let th = high;
	al = add(al, ah, bl, bh);
	ah = high;
	const rl = rotr(al, ah, 7);
	tl = add(tl, th, rl, high);
	th = high;
	al = add(al, ah, cl, ch);
	ah = high;
	pair[at] = add(al, ah, zl, zh);
	pair[at + 1] = high;
	sl = add(sl, sh, tl, th);
	sh = high;
	tl = rotr(al, ah, 31);
	pair[at + 2] = add(tl, high, sl, sh);
	pair[at + 3] = high;
}

function hash33to64(view: DataView, start: number, length: number, isLibcxx = false): number {
	const end = start + length;
	let al = add(view.getInt32(end - 16, true), view.getInt32(end - 12, true), length, 0);
	al = mul(al, high, K0L, K0H);
	al = add(al, high, view.getInt32(start, true), view.getInt32(start + 4, true));
	const cl = view.getInt32(start + 16, true);
	const ch = view.getInt32(start + 20, true);
	half33to64(
		al,
		high,
		view.getInt32(start + 8, true),
		view.getInt32(start + 12, true),
		cl,
		ch,
		view.getInt32(start + 24, true),
		view.getInt32(start + 28, true),
		0,
	);
	const vfl = pair[0]!;
	const vfh = pair[1]!;
	const vsl = pair[2]!;
	const vsh = pair[3]!;
	let zl = view.getInt32(end - 8, true);
	let zh = view.getInt32(end - 4, true);
	if (isLibcxx) {
		zl = add(zl, zh, view.getInt32(start + 24, true), view.getInt32(start + 28, true));
		zh = high;
	}
	al = add(cl, ch, view.getInt32(end - 32, true), view.getInt32(end - 28, true));
	half33to64(
		al,
		high,
		view.getInt32(end - 24, true),
		view.getInt32(end - 20, true),
		view.getInt32(end - 16, true),
		view.getInt32(end - 12, true),
		zl,
		zh,
		0,
	);
	let rl = add(vfl, vfh, pair[2]!, pair[3]!);
	rl = mul(rl, high, K2L, K2H);
	const rh = high;
	let sl = add(pair[0]!, pair[1]!, vsl, vsh);
	sl = mul(sl, high, K0L, K0H);
	rl = add(rl, rh, sl, high);
	rl = xorShift(rl, high, 47);
	rl = mul(rl, high, K0L, K0H);
	rl = add(rl, high, vsl, vsh);
	rl = xorShift(rl, high, 47);
	return mul(rl, high, K2L, K2H);
}

/** The state of the hash of long texts: x, y, z, v (two numbers) and w (two numbers), each as low and high word. */
const state = new Int32Array(14);
const X = 0;
const Y = 2;
const Z = 4;
const V = 6;
const W = 10;

/** Mixes 32 bytes and the seeds a and b into the two numbers at `to`. */
function weakHash32(view: DataView, p: number, al: number, ah: number, bl: number, bh: number, to: number): void {
	const zl = view.getInt32(p + 24, true);
	const zh = view.getInt32(p + 28, true);
	al = add(al, ah, view.getInt32(p, true), view.getInt32(p + 4, true));
	ah = high;
	bl = add(bl, bh, al, ah);
	bl = add(bl, high, zl, zh);
	bl = rotr(bl, high, 21);
	bh = high;
	const cl = al;
	const ch = ah;
	al = add(al, ah, view.getInt32(p + 8, true), view.getInt32(p + 12, true));
	al = add(al, high, view.getInt32(p + 16, true), view.getInt32(p + 20, true));
	ah = high;
	const rl = rotr(al, ah, 44);
	bl = add(bl, bh, rl, high);
	bh = high;
	state[to] = add(al, ah, zl, zh);
	state[to + 1] = high;
	state[to + 2] = add(bl, bh, cl, ch);
	state[to + 3] = high;
}

/** From this size on bytes are hashed by a kernel, in pieces of the second size, behind the state in its memory. */
const LEAST_FOR_KERNEL = 512;
const PIECE = 1 << 16;
const stateBytes = new Uint8Array(state.buffer);

/** Mixes blocks of 64 bytes into {@link state}. */
function mixBlocks(view: DataView, start: number, end: number): void {
	const quick = end - start >= LEAST_FOR_KERNEL ? kernels() : undefined;
	if (!quick) {
		mixSlowly(view, start, end);
		return;
	}
	const memory = quick.bytes(64 + PIECE);
	memory.set(stateBytes);
	for (let p = start; p < end; p += PIECE) {
		const size = Math.min(PIECE, end - p);
		memory.set(new Uint8Array(view.buffer, view.byteOffset + p, size), 64);
		quick.run.city_mix(0, 64, 64 + size);
	}
	stateBytes.set(memory.subarray(0, stateBytes.length));
}

/** Written out by hand, since checksums of whole blocks go through here where there are no kernels. */
function mixSlowly(view: DataView, start: number, end: number): void {
	let xl = state[X]!;
	let xh = state[X + 1]!;
	let yl = state[Y]!;
	let yh = state[Y + 1]!;
	let zl = state[Z]!;
	let zh = state[Z + 1]!;
	let v1l = state[V]!;
	let v1h = state[V + 1]!;
	let v2l = state[V + 2]!;
	let v2h = state[V + 3]!;
	let w1l = state[W]!;
	let w1h = state[W + 1]!;
	let w2l = state[W + 2]!;
	let w2h = state[W + 3]!;
	for (let p = start; p < end; p += 64) {
		// x = rotr(x + y + v1 + data[2], 37) * K1
		let word = view.getInt32(p + 16, true);
		let s = (xl + yl) | 0;
		let t = (s + v1l) | 0;
		let low = (t + word) | 0;
		let top = (xh + yh + v1h + view.getInt32(p + 20, true) + carry(s, yl) + carry(t, v1l) + carry(low, word)) | 0;
		s = (top >>> 5) | (low << 27);
		t = (low >>> 5) | (top << 27);
		xl = Math.imul(s, K1L);
		xh = (mulHigh(s, K1L) + Math.imul(s, K1H) + Math.imul(t, K1L)) | 0;

		// y = rotr(y + v2 + data[6], 42) * K1
		word = view.getInt32(p + 48, true);
		s = (yl + v2l) | 0;
		low = (s + word) | 0;
		top = (yh + v2h + view.getInt32(p + 52, true) + carry(s, v2l) + carry(low, word)) | 0;
		s = (top >>> 10) | (low << 22);
		t = (low >>> 10) | (top << 22);
		yl = Math.imul(s, K1L) ^ v1l;
		yh = (mulHigh(s, K1L) + Math.imul(s, K1H) + Math.imul(t, K1L)) ^ v1h;
		xl ^= w2l;
		xh ^= w2h;

		// z = rotr(z ^ w1, 33)
		s = zl ^ w1l;
		t = zh ^ w1h;
		zl = (t >>> 1) | (s << 31);
		zh = (s >>> 1) | (t << 31);

		// v = weakHash32(data[0..3], v2 * K1, x + w1)
		word = view.getInt32(p, true);
		let al = (Math.imul(v2l, K1L) + word) | 0;
		let ah = (mulHigh(v2l, K1L) + Math.imul(v2l, K1H) + Math.imul(v2h, K1L) + view.getInt32(p + 4, true) + carry(al, word)) | 0;
		let dl = view.getInt32(p + 24, true);
		let dh = view.getInt32(p + 28, true);
		s = (xl + w1l) | 0;
		t = (s + al) | 0;
		low = (t + dl) | 0;
		top = (xh + w1h + ah + dh + carry(s, w1l) + carry(t, al) + carry(low, dl)) | 0;
		let bl = (low >>> 21) | (top << 11);
		let bh = (top >>> 21) | (low << 11);
		word = view.getInt32(p + 8, true);
		s = (al + word) | 0;
		t = view.getInt32(p + 16, true);
		low = (s + t) | 0;
		top = (ah + view.getInt32(p + 12, true) + view.getInt32(p + 20, true) + carry(s, word) + carry(low, t)) | 0;
		s = (top >>> 12) | (low << 20);
		bh = (bh + ((low >>> 12) | (top << 20))) | 0;
		bl = (bl + s) | 0;
		bh = (bh + carry(bl, s)) | 0;
		v1l = (low + dl) | 0;
		v1h = (top + dh + carry(v1l, dl)) | 0;
		v2l = (bl + al) | 0;
		v2h = (bh + ah + carry(v2l, al)) | 0;

		// w = weakHash32(data[4..7], z + w2, y)
		word = view.getInt32(p + 32, true);
		s = (zl + w2l) | 0;
		al = (s + word) | 0;
		ah = (zh + w2h + view.getInt32(p + 36, true) + carry(s, w2l) + carry(al, word)) | 0;
		dl = view.getInt32(p + 56, true);
		dh = view.getInt32(p + 60, true);
		s = (yl + al) | 0;
		low = (s + dl) | 0;
		top = (yh + ah + dh + carry(s, al) + carry(low, dl)) | 0;
		bl = (low >>> 21) | (top << 11);
		bh = (top >>> 21) | (low << 11);
		word = view.getInt32(p + 40, true);
		s = (al + word) | 0;
		t = view.getInt32(p + 48, true);
		low = (s + t) | 0;
		top = (ah + view.getInt32(p + 44, true) + view.getInt32(p + 52, true) + carry(s, word) + carry(low, t)) | 0;
		s = (top >>> 12) | (low << 20);
		bh = (bh + ((low >>> 12) | (top << 20))) | 0;
		bl = (bl + s) | 0;
		bh = (bh + carry(bl, s)) | 0;
		w1l = (low + dl) | 0;
		w1h = (top + dh + carry(w1l, dl)) | 0;
		w2l = (bl + al) | 0;
		w2h = (bh + ah + carry(w2l, al)) | 0;

		s = zl;
		t = zh;
		zl = xl;
		zh = xh;
		xl = s;
		xh = t;
	}
	state[X] = xl;
	state[X + 1] = xh;
	state[Y] = yl;
	state[Y + 1] = yh;
	state[Z] = zl;
	state[Z + 1] = zh;
	state[V] = v1l;
	state[V + 1] = v1h;
	state[V + 2] = v2l;
	state[V + 3] = v2h;
	state[W] = w1l;
	state[W + 1] = w1h;
	state[W + 2] = w2l;
	state[W + 3] = w2h;
}

function hashLong(view: DataView, start: number, length: number): number {
	const end = start + length;
	const yl = view.getInt32(end - 16, true) ^ K1L;
	const yh = view.getInt32(end - 12, true) ^ K1H;
	weakHash32(view, end - 64, length, 0, yl, yh, V);
	let al = mul(length, 0, K1L, K1H);
	weakHash32(view, end - 32, al, high, K0L, K0H, W);
	al = xorShift(state[V + 2]!, state[V + 3]!, 47);
	al = mul(al, high, K1L, K1H);
	const zl = add(al, high, view.getInt32(end - 56, true) ^ K0L, view.getInt32(end - 52, true) ^ K0H);
	state[Z] = zl;
	state[Z + 1] = high;
	al = add(zl, high, view.getInt32(start, true), view.getInt32(start + 4, true));
	al = rotr(al, high, 39);
	state[X] = mul(al, high, K1L, K1H);
	state[X + 1] = high;
	al = rotr(yl, yh, 33);
	state[Y] = mul(al, high, K1L, K1H);
	state[Y + 1] = high;

	mixBlocks(view, start, start + ((length - 1) & ~63));

	let ul = hash128to64(state[V]!, state[V + 1]!, state[W]!, state[W + 1]!);
	let uh = high;
	al = xorShift(state[Y]!, state[Y + 1]!, 47);
	al = mul(al, high, K1L, K1H);
	ul = add(ul, uh, al, high);
	ul = add(ul, high, state[Z]!, state[Z + 1]!);
	uh = high;
	const vl = hash128to64(state[V + 2]!, state[V + 3]!, state[W + 2]!, state[W + 3]!);
	return hash128to64(ul, uh, add(vl, high, state[X]!, state[X + 1]!), high);
}

export const cityHash64Into: HashInto = (bytes, start, end, out, at) => {
	const view = viewOf(bytes);
	const length = end - start;
	if (length <= 16) out[at] = hash0to16(view, start, length);
	else if (length <= 32) out[at] = hash17to32(view, start, length);
	else if (length <= 64) out[at] = hash33to64(view, start, length);
	else out[at] = hashLong(view, start, length);
	out[at + 1] = high;
};

/** Long texts in version 1.0.3. */
function hashLongNew(view: DataView, start: number, length: number): number {
	const end = start + length;
	let xl = view.getInt32(end - 40, true);
	let xh = view.getInt32(end - 36, true);
	let yl = add(view.getInt32(end - 16, true), view.getInt32(end - 12, true), view.getInt32(end - 56, true), view.getInt32(end - 52, true));
	let yh = high;
	let zl = add(view.getInt32(end - 48, true), view.getInt32(end - 44, true), length, 0);
	zl = hash128to64(zl, high, view.getInt32(end - 24, true), view.getInt32(end - 20, true));
	let zh = high;
	weakHash32(view, end - 64, length, 0, zl, zh, V);
	let tl = add(yl, yh, K1L, K1H);
	weakHash32(view, end - 32, tl, high, xl, xh, W);
	xl = mul(xl, xh, K1L, K1H);
	xl = add(xl, high, view.getInt32(start, true), view.getInt32(start + 4, true));
	xh = high;
	for (let p = start, stop = start + ((length - 1) & ~63); p < stop; p += 64) {
		xl = add(xl, xh, yl, yh);
		xl = add(xl, high, state[V]!, state[V + 1]!);
		xl = add(xl, high, view.getInt32(p + 8, true), view.getInt32(p + 12, true));
		xl = rotr(xl, high, 37);
		xl = mul(xl, high, K1L, K1H) ^ state[W + 2]!;
		xh = high ^ state[W + 3]!;
		yl = add(yl, yh, state[V + 2]!, state[V + 3]!);
		yl = add(yl, high, view.getInt32(p + 48, true), view.getInt32(p + 52, true));
		yl = rotr(yl, high, 42);
		yl = mul(yl, high, K1L, K1H);
		yl = add(yl, high, state[V]!, state[V + 1]!);
		yl = add(yl, high, view.getInt32(p + 40, true), view.getInt32(p + 44, true));
		yh = high;
		zl = add(zl, zh, state[W]!, state[W + 1]!);
		zl = rotr(zl, high, 33);
		zl = mul(zl, high, K1L, K1H);
		zh = high;
		tl = mul(state[V + 2]!, state[V + 3]!, K1L, K1H);
		let th = high;
		let sl = add(xl, xh, state[W]!, state[W + 1]!);
		weakHash32(view, p, tl, th, sl, high, V);
		tl = add(zl, zh, state[W + 2]!, state[W + 3]!);
		th = high;
		sl = add(yl, yh, view.getInt32(p + 16, true), view.getInt32(p + 20, true));
		weakHash32(view, p + 32, tl, th, sl, high, W);
		tl = xl;
		th = xh;
		xl = zl;
		xh = zh;
		zl = tl;
		zh = th;
	}
	yl = xorShift(yl, yh, 47);
	yl = mul(yl, high, K1L, K1H);
	zl = add(yl, high, zl, zh);
	zh = high;
	let ul = hash128to64(state[V]!, state[V + 1]!, state[W]!, state[W + 1]!);
	ul = add(ul, high, zl, zh);
	const uh = high;
	const vl = hash128to64(state[V + 2]!, state[V + 3]!, state[W + 2]!, state[W + 3]!);
	return hash128to64(ul, uh, add(vl, high, xl, xh), high);
}

/** `std::hash` of libc++ for strings: CityHash64 as it differs from 1.0.2 for more than 32 bytes. */
export const cityHash64New: (bytes: Uint8Array) => bigint = toBigInt64((bytes, start, end, out, at) => {
	const length = end - start;
	if (length <= 32) {
		cityHash64Into(bytes, start, end, out, at);
		return;
	}
	const view = viewOf(bytes);
	out[at] = length <= 64 ? hash33to64(view, start, length, true) : hashLongNew(view, start, length);
	out[at + 1] = high;
});

/** `shiftMix(x * K1) * K1` */
function mixWord(low: number, top: number): number {
	let l = mul(low, top, K1L, K1H);
	l = xorShift(l, high, 47);
	return mul(l, high, K1L, K1H);
}

/** The hash of up to 127 bytes with the seed (a, b). */
function cityMurmur(
	view: DataView,
	start: number,
	length: number,
	al: number,
	ah: number,
	bl: number,
	bh: number,
	out: Int32Array,
	at: number,
): void {
	const end = start + length;
	let cl: number;
	let ch: number;
	let dl: number;
	let dh: number;
	if (length <= 16) {
		al = mixWord(al, ah);
		ah = high;
		cl = hash0to16(view, start, length);
		ch = high;
		const tl = mul(bl, bh, K1L, K1H);
		cl = add(cl, ch, tl, high);
		ch = high;
		dl = length >= 8 ? add(al, ah, view.getInt32(start, true), view.getInt32(start + 4, true)) : add(al, ah, cl, ch);
		dl = xorShift(dl, high, 47);
		dh = high;
	} else {
		cl = add(view.getInt32(end - 8, true), view.getInt32(end - 4, true), K1L, K1H);
		cl = hash128to64(cl, high, al, ah);
		ch = high;
		const tl = add(cl, ch, view.getInt32(end - 16, true), view.getInt32(end - 12, true));
		const th = high;
		dl = add(bl, bh, length, 0);
		dl = hash128to64(dl, high, tl, th);
		dh = high;
		al = add(al, ah, dl, dh);
		ah = high;
		for (let p = start; p < end - 16; p += 16) {
			let tl = mixWord(view.getInt32(p, true), view.getInt32(p + 4, true));
			al = mul(al ^ tl, ah ^ high, K1L, K1H);
			ah = high;
			bl ^= al;
			bh ^= ah;
			tl = mixWord(view.getInt32(p + 8, true), view.getInt32(p + 12, true));
			cl = mul(cl ^ tl, ch ^ high, K1L, K1H);
			ch = high;
			dl ^= cl;
			dh ^= ch;
		}
	}
	al = hash128to64(al, ah, cl, ch);
	ah = high;
	bl = hash128to64(dl, dh, bl, bh);
	bh = high;
	out[at] = al ^ bl;
	out[at + 1] = ah ^ bh;
	out[at + 2] = hash128to64(bl, bh, al, ah);
	out[at + 3] = high;
}

/** The hash of 128 bytes and more with the seed (x, y). */
function hash128Long(
	view: DataView,
	start: number,
	length: number,
	xl: number,
	xh: number,
	yl: number,
	yh: number,
	out: Int32Array,
	at: number,
): void {
	state[X] = xl;
	state[X + 1] = xh;
	state[Y] = yl;
	state[Y + 1] = yh;
	let zl = mul(length | 0, Math.floor(length / 2 ** 32), K1L, K1H);
	let zh = high;
	state[Z] = zl;
	state[Z + 1] = zh;
	let al = rotr(yl ^ K1L, yh ^ K1H, 49);
	al = mul(al, high, K1L, K1H);
	let v1l = add(al, high, view.getInt32(start, true), view.getInt32(start + 4, true));
	let v1h = high;
	state[V] = v1l;
	state[V + 1] = v1h;
	al = rotr(v1l, v1h, 42);
	al = mul(al, high, K1L, K1H);
	state[V + 2] = add(al, high, view.getInt32(start + 8, true), view.getInt32(start + 12, true));
	state[V + 3] = high;
	al = add(yl, yh, zl, zh);
	al = rotr(al, high, 35);
	al = mul(al, high, K1L, K1H);
	state[W] = add(al, high, xl, xh);
	state[W + 1] = high;
	al = add(xl, xh, view.getInt32(start + 88, true), view.getInt32(start + 92, true));
	al = rotr(al, high, 53);
	state[W + 2] = mul(al, high, K1L, K1H);
	state[W + 3] = high;

	const rest = length % 128;
	const p = start + length - rest;
	mixBlocks(view, start, p);

	xl = state[X]!;
	xh = state[X + 1]!;
	zl = state[Z]!;
	zh = state[Z + 1]!;
	v1l = state[V]!;
	v1h = state[V + 1]!;
	let w1l = state[W]!;
	let w1h = state[W + 1]!;
	al = rotr(w1l, w1h, 37);
	al = mul(al, high, K0L, K0H);
	al = add(al, high, zl, zh);
	yl = add(al, high, state[Y]!, state[Y + 1]!);
	yh = high;
	al = add(v1l, v1h, zl, zh);
	al = rotr(al, high, 49);
	al = mul(al, high, K0L, K0H);
	xl = add(al, high, xl, xh);
	xh = high;
	for (let done = 32; done < rest + 32; done += 32) {
		const q = p + rest - done;
		al = sub(yl, yh, xl, xh);
		al = rotr(al, high, 42);
		al = mul(al, high, K0L, K0H);
		yl = add(al, high, state[V + 2]!, state[V + 3]!);
		yh = high;
		w1l = add(w1l, w1h, view.getInt32(q + 16, true), view.getInt32(q + 20, true));
		w1h = high;
		al = rotr(xl, xh, 49);
		al = mul(al, high, K0L, K0H);
		xl = add(al, high, w1l, w1h);
		xh = high;
		w1l = add(w1l, w1h, state[V]!, state[V + 1]!);
		w1h = high;
		weakHash32(view, q, state[V]!, state[V + 1]!, state[V + 2]!, state[V + 3]!, V);
	}

	const v2l = state[V + 2]!;
	const v2h = state[V + 3]!;
	const w2l = state[W + 2]!;
	const w2h = state[W + 3]!;
	xl = hash128to64(xl, xh, state[V]!, state[V + 1]!);
	xh = high;
	yl = hash128to64(yl, yh, w1l, w1h);
	yh = high;
	al = add(xl, xh, v2l, v2h);
	al = hash128to64(al, high, w2l, w2h);
	out[at] = add(al, high, yl, yh);
	out[at + 1] = high;
	const bl = add(yl, yh, v2l, v2h);
	const bh = high;
	al = add(xl, xh, w2l, w2h);
	out[at + 2] = hash128to64(al, high, bl, bh);
	out[at + 3] = high;
}

export const cityHash128Into: HashInto = (bytes, start, end, out, at) => {
	const view = viewOf(bytes);
	const length = end - start;
	if (length >= 16) {
		const al = view.getInt32(start, true) ^ K3L;
		const ah = view.getInt32(start + 4, true) ^ K3H;
		const bl = view.getInt32(start + 8, true);
		const bh = view.getInt32(start + 12, true);
		if (length >= 144) hash128Long(view, start + 16, length - 16, al, ah, bl, bh, out, at);
		else cityMurmur(view, start + 16, length - 16, al, ah, bl, bh, out, at);
	} else if (length >= 8) {
		const al = mul(length, 0, K0L, K0H) ^ view.getInt32(start, true);
		const ah = high ^ view.getInt32(start + 4, true);
		cityMurmur(view, end, 0, al, ah, view.getInt32(end - 8, true) ^ K1L, view.getInt32(end - 4, true) ^ K1H, out, at);
	} else cityMurmur(view, start, length, K0L, K0H, K1L, K1H, out, at);
};

/** `CityHash128WithSeed`. The seed is four words, lowest first, and may be the place where the result goes. */
export function cityHash128SeededInto(bytes: Uint8Array, start: number, end: number, seed: Int32Array, out: Int32Array, at = 0): void {
	const hash = end - start >= 128 ? hash128Long : cityMurmur;
	hash(viewOf(bytes), start, end - start, seed[0]!, seed[1]!, seed[2]!, seed[3]!, out, at);
}

export const cityHash64 = toBigInt64(cityHash64Into);
/** The first 8 bytes of the hash are the low half. */
export const cityHash128 = toBigInt128(cityHash128Into);
