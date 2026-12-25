/** Hashes of whole numbers. */
import { kernels } from "../kernels/index.ts";
import { carry, give, type HashInto, high, joinWords, mulHigh } from "./words.ts";

/** The last steps of MurmurHash3 on one 64-bit number, the usual hash of numbers in hash tables. The high word is left in `high` of words.ts. */
export function intHash64Words(low: number, top: number): number {
	low ^= top >>> 1;
	let next = (mulHigh(low, 0xed558ccd) + Math.imul(low, 0xff51afd7) + Math.imul(top, 0xed558ccd)) | 0;
	low = Math.imul(low, 0xed558ccd) ^ (next >>> 1);
	top = next;
	next = (mulHigh(low, 0x1a85ec53) + Math.imul(low, 0xc4ceb9fe) + Math.imul(top, 0x1a85ec53)) | 0;
	return give(Math.imul(low, 0x1a85ec53) ^ (next >>> 1), next);
}

/** Kernels take so many numbers at once, and are not used for fewer than the least. */
const CHUNK = 1 << 14;
const LEAST = 32;

/** Hashes a column of 64-bit integers, given as their words, into `out`. */
export function intHash64Column(words: Int32Array, out: Int32Array = new Int32Array(words.length), xorLow = 0, xorHigh = 0): Int32Array {
	const quick = words.length >= 2 * LEAST ? kernels() : undefined;
	if (quick) {
		const memory = new Int32Array(quick.bytes(8 * CHUNK).buffer, 0, 2 * CHUNK);
		for (let start = 0; start < words.length; start += 2 * CHUNK) {
			const part = words.subarray(start, start + 2 * CHUNK);
			memory.set(part);
			quick.run.int_hash_64(0, part.length / 2, xorLow, xorHigh);
			out.set(memory.subarray(0, part.length), start);
		}
		return out;
	}
	for (let i = 0; i < words.length; i += 2) {
		const top = words[i + 1]! ^ xorHigh;
		let low = words[i]! ^ xorLow ^ (top >>> 1);
		let next = (mulHigh(low, 0xed558ccd) + Math.imul(low, 0xff51afd7) + Math.imul(top, 0xed558ccd)) | 0;
		low = Math.imul(low, 0xed558ccd) ^ (next >>> 1);
		next = (mulHigh(low, 0x1a85ec53) + Math.imul(low, 0xc4ceb9fe) + Math.imul(next, 0x1a85ec53)) | 0;
		out[i] = Math.imul(low, 0x1a85ec53) ^ (next >>> 1);
		out[i + 1] = next;
	}
	return out;
}

export function intHash64(value: bigint): bigint {
	const low = intHash64Words(Number(BigInt.asIntN(32, value)), Number(BigInt.asIntN(32, value >> 32n)));
	return joinWords(low, high);
}

/** Hash of a 64-bit number with 32 bits. The two seeds are the words of its salt. */
export function intHash32Words(low: number, top: number, saltLow = 0, saltHigh = 0): number {
	low ^= saltLow;
	top ^= saltHigh;
	// key = ~key + (key << 18)
	let l = low << 18;
	let h = (top << 18) | (low >>> 14);
	let sum = (l + ~low) | 0;
	h = (h + ~top + carry(sum, l)) | 0;
	// key ^= rotr(key, 31)
	l = sum ^ ((sum >>> 31) | (h << 1));
	h ^= (h >>> 31) | (sum << 1);
	// key *= 21
	sum = Math.imul(l, 21);
	h = (Math.imul(h, 21) + Math.floor(((l >>> 0) * 21) / 2 ** 32)) | 0;
	// key ^= rotr(key, 11)
	l = sum ^ ((sum >>> 11) | (h << 21));
	h ^= (h >>> 11) | (sum << 21);
	// key += key << 6
	const shifted = l << 6;
	sum = (l + shifted) | 0;
	h = (h + ((h << 6) | (l >>> 26)) + carry(sum, shifted)) | 0;
	// key ^= rotr(key, 22)
	return sum ^ ((sum >>> 22) | (h << 10));
}

/** {@link intHash32Words} for a column of 64-bit integers, given as their words. */
export function intHash32Column(words: Int32Array, saltLow = 0, saltHigh = 0): Uint32Array {
	const hashes = new Uint32Array(words.length / 2);
	const quick = hashes.length >= LEAST ? kernels() : undefined;
	if (!quick) {
		for (let i = 0; i < hashes.length; i++) hashes[i] = intHash32Words(words[2 * i]!, words[2 * i + 1]!, saltLow, saltHigh);
		return hashes;
	}
	const { buffer } = quick.bytes(8 * CHUNK);
	const memory = new Int32Array(buffer, 0, 2 * CHUNK);
	for (let start = 0; start < hashes.length; start += CHUNK) {
		const part = words.subarray(2 * start, 2 * (start + CHUNK));
		memory.set(part);
		quick.run.int_hash_32(0, part.length / 2, saltLow, saltHigh, 0);
		hashes.set(new Uint32Array(buffer, 0, part.length / 2), start);
	}
	return hashes;
}

export function intHash32(value: bigint, salt = 0n): number {
	const key = value ^ salt;
	return intHash32Words(Number(BigInt.asIntN(32, key)), Number(BigInt.asIntN(32, key >> 32n))) >>> 0;
}

/** The salts of the SQL functions `int_hash64` and `int_hash32`. */
export const INT_HASH64_SALT = [0xae6da887 | 0, 0x4cf2d2ba] as const;
export const INT_HASH32_SALT = [0xe018bf45 | 0, 0x75d9543d] as const;

/** `h = 31 * h + byte` with signed bytes, as `String.hashCode` of Java does for ASCII. */
export const javaHashInto: HashInto = (bytes, start, end, out, at) => {
	let hash = 0;
	for (let i = start; i < end; i++) hash = (Math.imul(hash, 31) + ((bytes[i]! << 24) >> 24)) | 0;
	out[at] = hash;
};
