/** MetroHash, the first 64-bit version, with seed 0. */
import { add, type HashInto, high, mul, rotr, viewOf } from "./words.ts";

const K0 = 0xc83a91e1 | 0;
const K1 = 0x8648dbdb | 0;
const K2 = 0x7bdec03b;
const K3 = 0x2f5870a5;

/** `K2 * K0`, the state for no bytes. */
const START_LOW = mul(K2, 0, K0, 0);
const START_HIGH = high;

const lanes = new Int32Array(8);

/** `rotr((a + b) * k + c, 33) * m` of three lanes, mixed into the lane `to`. */
function mixLanes(to: number, a: number, b: number, k: number, c: number, m: number): void {
	let l = add(lanes[2 * a]!, lanes[2 * a + 1]!, lanes[2 * b]!, lanes[2 * b + 1]!);
	l = mul(l, high, k, 0);
	l = add(l, high, lanes[2 * c]!, lanes[2 * c + 1]!);
	l = rotr(l, high, 33);
	lanes[2 * to]! ^= mul(l, high, m, 0);
	lanes[2 * to + 1]! ^= high;
}

export const metroHash64Into: HashInto = (bytes, start, end, out, at) => {
	const view = viewOf(bytes);
	const length = end - start;
	let hl = add(START_LOW, START_HIGH, length, 0);
	let hh = high;
	let p = start;
	if (length >= 32) {
		for (let i = 0; i < 8; i += 2) {
			lanes[i] = hl;
			lanes[i + 1] = hh;
		}
		const stop = end - 32;
		do {
			for (let i = 0; i < 4; i++, p += 8) {
				let l = mul(view.getInt32(p, true), view.getInt32(p + 4, true), i === 0 ? K0 : i === 1 ? K1 : i === 2 ? K2 : K3, 0);
				l = add(l, high, lanes[2 * i]!, lanes[2 * i + 1]!);
				l = rotr(l, high, 29);
				const other = (2 * i + 4) & 7;
				lanes[2 * i] = add(l, high, lanes[other]!, lanes[other + 1]!);
				lanes[2 * i + 1] = high;
			}
		} while (p <= stop);
		mixLanes(2, 0, 3, K0, 1, K1);
		mixLanes(3, 1, 2, K1, 0, K0);
		mixLanes(0, 0, 2, K0, 3, K1);
		mixLanes(1, 1, 3, K1, 2, K0);
		hl = add(hl, hh, lanes[0]! ^ lanes[2]!, lanes[1]! ^ lanes[3]!);
		hh = high;
	}
	if (end - p >= 16) {
		let al = mul(view.getInt32(p, true), view.getInt32(p + 4, true), K0, 0);
		al = add(al, high, hl, hh);
		al = rotr(al, high, 33);
		al = mul(al, high, K1, 0);
		let ah = high;
		let bl = mul(view.getInt32(p + 8, true), view.getInt32(p + 12, true), K1, 0);
		bl = add(bl, high, hl, hh);
		bl = rotr(bl, high, 33);
		bl = mul(bl, high, K2, 0);
		let bh = high;
		let t = mul(al, ah, K0, 0);
		t = rotr(t, high, 35);
		al ^= add(t, high, bl, bh);
		ah ^= high;
		t = mul(bl, bh, K3, 0);
		t = rotr(t, high, 35);
		bl ^= add(t, high, al, ah);
		bh ^= high;
		hl = add(hl, hh, bl, bh);
		hh = high;
		p += 16;
	}
	const mix = (low: number, top: number, bits: number): void => {
		let l = mul(low, top, K3, 0);
		hl = add(hl, hh, l, high);
		hh = high;
		l = rotr(hl, hh, bits);
		hl ^= mul(l, high, K1, 0);
		hh ^= high;
	};
	if (end - p >= 8) {
		mix(view.getInt32(p, true), view.getInt32(p + 4, true), 33);
		p += 8;
	}
	if (end - p >= 4) {
		mix(view.getInt32(p, true), 0, 15);
		p += 4;
	}
	if (end - p >= 2) {
		mix(view.getUint16(p, true), 0, 13);
		p += 2;
	}
	if (end - p >= 1) mix(view.getUint8(p), 0, 25);
	hl ^= rotr(hl, hh, 33);
	hh ^= high;
	hl = mul(hl, hh, K0, 0);
	hh = high;
	hl ^= rotr(hl, hh, 33);
	hh ^= high;
	out[at] = hl;
	out[at + 1] = hh;
};
