/** wyhash, final version 4, with seed 0 and the default secret. */
import { type HashInto, high, mulFold, mulWide, product, viewOf } from "./words.ts";

const S0L = 0x78bd642f;
const S0H = 0xa0761d64 | 0;
const S1L = 0xa0b428db | 0;
const S1H = 0xe7037ed1 | 0;
const S2L = 0x9c88c6e3 | 0;
const S2H = 0x8ebc6af0 | 0;
const S3L = 0x75374cc3;
const S3H = 0x589965cc;
/** The seed 0 after its first step. */
const SEED_LOW = 0x3a788d2c | 0;
const SEED_HIGH = 0x1ff5c292 | 0;

export const wyHash64Into: HashInto = (bytes, start, end, out, at) => {
	const view = viewOf(bytes);
	const length = end - start;
	let sl = SEED_LOW;
	let sh = SEED_HIGH;
	let al = 0;
	let ah = 0;
	let bl = 0;
	let bh = 0;
	if (length <= 16) {
		if (length >= 4) {
			const middle = (length >> 3) << 2;
			ah = view.getInt32(start, true);
			al = view.getInt32(start + middle, true);
			bh = view.getInt32(end - 4, true);
			bl = view.getInt32(end - 4 - middle, true);
		} else if (length > 0) al = (view.getUint8(start) << 16) | (view.getUint8(start + (length >> 1)) << 8) | view.getUint8(end - 1);
	} else {
		let p = start;
		if (length > 48) {
			let tl = sl;
			let th = sh;
			let ul = sl;
			let uh = sh;
			for (; end - p > 48; p += 48) {
				sl = mixPair(view, p, S1L, S1H, sl, sh);
				sh = high;
				tl = mixPair(view, p + 16, S2L, S2H, tl, th);
				th = high;
				ul = mixPair(view, p + 32, S3L, S3H, ul, uh);
				uh = high;
			}
			sl ^= tl ^ ul;
			sh ^= th ^ uh;
		}
		for (; end - p > 16; p += 16) {
			sl = mixPair(view, p, S1L, S1H, sl, sh);
			sh = high;
		}
		al = view.getInt32(end - 16, true);
		ah = view.getInt32(end - 12, true);
		bl = view.getInt32(end - 8, true);
		bh = view.getInt32(end - 4, true);
	}
	mulWide(al ^ S1L, ah ^ S1H, bl ^ sl, bh ^ sh);
	out[at] = mulFold(product[0]! ^ S0L ^ length, product[1]! ^ S0H, product[2]! ^ S1L, product[3]! ^ S1H);
	out[at + 1] = high;
};

/** 16 bytes with a part of the secret and the seed. */
function mixPair(view: DataView, p: number, secretLow: number, secretHigh: number, low: number, top: number): number {
	return mulFold(
		view.getInt32(p, true) ^ secretLow,
		view.getInt32(p + 4, true) ^ secretHigh,
		view.getInt32(p + 8, true) ^ low,
		view.getInt32(p + 12, true) ^ top,
	);
}
