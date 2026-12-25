/** Hashes that spread keys over buckets so that few keys move when the number of buckets grows. */
import { high, mul } from "./words.ts";

/** The bucket of a 64-bit key, by "A Fast, Minimal Memory, Consistent Hash Algorithm" of Lamping and Veach. */
export function jumpConsistentHash(low: number, top: number, buckets: number): number {
	let bucket = -1;
	let next = 0;
	while (next < buckets) {
		bucket = next;
		low = (mul(low, top, 0x87b0b0fd | 0, 0x27bb2ee6) + 1) | 0;
		top = (high + Number(low === 0)) | 0;
		next = Math.trunc((bucket + 1) * (2 ** 31 / ((top >>> 1) + 1)));
	}
	return bucket;
}

/** Number of bits that are set. */
function countBits(value: number): number {
	let count = 0;
	for (; value !== 0; value &= value - 1) count++;
	return count;
}

/** The bucket if there are `size` of them, a power of two. */
function bucketOfPower(a: number, b: number, c: number, size: number): number {
	const block = c & (size - 1);
	if (block < 2) return block;
	const top = 1 << (31 - Math.clz32(block));
	return top + ((countBits(block) % 2 === 0 ? a : b) & (top - 1));
}

/** The bucket of a 64-bit key by Konstantin Oblakov's algorithm, for up to 32768 buckets. */
export function kostikConsistentHash(low: number, top: number, buckets: number): number {
	if (buckets === 1) return 0;
	const a = low & 0xffff;
	const b = low >>> 16;
	const c = top & 0xffff;
	const d = top >>> 16;
	const bits = 32 - Math.clz32(buckets - 1);
	const large = bucketOfPower(a, b, c, 1 << bits);
	if (large < buckets) return large;
	// The bits that no block uses are put together to one number. Only its remainder is needed, which is found part by part.
	const divisor = large * (large + 1);
	let rest = ((d << (16 - bits)) | (c >> bits)) % divisor;
	rest = (rest * 2 ** (17 - bits) + (b >> (bits - 1))) % divisor;
	rest = (rest * 2 ** (17 - bits) + (a >> (bits - 1))) % divisor;
	const moved = Math.floor(rest / (1 << bits)) + (1 << (bits - 1));
	return moved < buckets ? moved : bucketOfPower(a, b, c, 1 << (bits - 1));
}
