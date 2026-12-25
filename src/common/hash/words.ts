/**
 * Arithmetic on 64-bit integers that are held as two 32-bit words, for hashes. Each function returns the low word and leaves the high
 * word in {@link high}, to be taken right after the call:
 *
 *     xl = add(xl, xh, yl, yh);
 *     xh = high;
 */
export let high = 0;

/** Gives a number that was computed word by word: leaves `top` in {@link high} and returns `low`. */
export function give(low: number, top: number): number {
	high = top | 0;
	return low | 0;
}

export function add(al: number, ah: number, bl: number, bh: number): number {
	const low = (al + bl) | 0;
	high = (ah + bh + carry(low, bl)) | 0;
	return low;
}

export function sub(al: number, ah: number, bl: number, bh: number): number {
	high = (ah - bh - carry(al, bl)) | 0;
	return (al - bl) | 0;
}

/** Low 64 bits of the product. */
export function mul(al: number, ah: number, bl: number, bh: number): number {
	high = (mulHigh(al, bl) + Math.imul(al, bh) + Math.imul(ah, bl)) | 0;
	return Math.imul(al, bl);
}

/** Turns to the right by 1 to 63 bits. */
export function rotr(low: number, top: number, bits: number): number {
	if (bits >= 32) {
		if (bits === 32) {
			high = low;
			return top;
		}
		high = (low >>> (bits - 32)) | (top << (64 - bits));
		return (top >>> (bits - 32)) | (low << (64 - bits));
	}
	high = (top >>> bits) | (low << (32 - bits));
	return (low >>> bits) | (top << (32 - bits));
}

/** `x ^ (x >> bits)` for 1 to 63 bits. */
export function xorShift(low: number, top: number, bits: number): number {
	if (bits >= 32) {
		high = top;
		return low ^ (top >>> (bits - 32));
	}
	high = top ^ (top >>> bits);
	return low ^ ((low >>> bits) | (top << (32 - bits)));
}

/** 1 if `a` is less than `b` as unsigned numbers. This is the carry of the sum `a` of `b` and something else. */
export function carry(a: number, b: number): number {
	return Number(a >>> 0 < b >>> 0);
}

/** High word of the 64-bit product of two unsigned words. */
export function mulHigh(a: number, b: number): number {
	const a0 = a & 0xffff;
	const a1 = a >>> 16;
	const b0 = b & 0xffff;
	const b1 = b >>> 16;
	const middle = (Math.imul(a1, b0) + (Math.imul(a0, b0) >>> 16)) | 0;
	const rest = (Math.imul(a0, b1) + (middle & 0xffff)) | 0;
	return (Math.imul(a1, b1) + (middle >>> 16) + (rest >>> 16)) | 0;
}

/** The four words of the last {@link mulWide}. */
export const product = new Int32Array(4);

/** All 128 bits of the product of two 64-bit numbers, to {@link product}. */
export function mulWide(al: number, ah: number, bl: number, bh: number): void {
	const second = (mulHigh(al, bl) >>> 0) + (Math.imul(al, bh) >>> 0) + (Math.imul(ah, bl) >>> 0);
	const third = (mulHigh(al, bh) >>> 0) + (mulHigh(ah, bl) >>> 0) + (Math.imul(ah, bh) >>> 0) + ((second / 0x1_0000_0000) | 0);
	product[0] = Math.imul(al, bl);
	product[1] = second;
	product[2] = third;
	product[3] = mulHigh(ah, bh) + ((third / 0x1_0000_0000) | 0);
}

/** The halves of the 128-bit product, mixed with xor. */
export function mulFold(al: number, ah: number, bl: number, bh: number): number {
	mulWide(al, ah, bl, bh);
	return give(product[0]! ^ product[2]!, product[1]! ^ product[3]!);
}

let lastBytes: Uint8Array | undefined;
let lastView: DataView = new DataView(new ArrayBuffer(0));

/** A view over the same bytes. The last one is kept, since hashes of a column ask for the same bytes in each row. */
export function viewOf(bytes: Uint8Array): DataView {
	if (bytes !== lastBytes) {
		lastBytes = bytes;
		lastView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}
	return lastView;
}

/** Hashes bytes `[start, end)` into 32-bit words, lowest first. The words go to `out[at]` and the following places. */
export type HashInto = (bytes: Uint8Array, start: number, end: number, out: Int32Array, at: number) => void;

const scratch = new Int32Array(4);

/** Makes a function that gives a 64-bit hash as a bigint. */
export function toBigInt64(hash: HashInto): (bytes: Uint8Array) => bigint {
	return (bytes) => {
		hash(bytes, 0, bytes.length, scratch, 0);
		return joinWords(scratch[0]!, scratch[1]!);
	};
}

/** Makes a function that gives a 128-bit hash as a bigint, with the first 8 bytes as the low half. */
export function toBigInt128(hash: HashInto): (bytes: Uint8Array) => bigint {
	return (bytes) => {
		hash(bytes, 0, bytes.length, scratch, 0);
		return joinWords(scratch[0]!, scratch[1]!) | (joinWords(scratch[2]!, scratch[3]!) << 64n);
	};
}

export function joinWords(low: number, top: number): bigint {
	return (BigInt(top >>> 0) << 32n) | BigInt(low >>> 0);
}
