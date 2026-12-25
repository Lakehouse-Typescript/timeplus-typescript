import { cityHash64Into, crc32cWords, hash128to64 } from "../../common/hash/index.ts";
import { high, mul, xorShift } from "../../common/hash/words.ts";

/** The hash that most tables of numbers have: CRC-32C over the 64-bit words of a key. */
export function crcOfWords2(words: Int32Array, at: number): number {
	return crc32cWords(-1, words[at]!, words[at + 1]!);
}

export function crcOfWords4(words: Int32Array, at: number): number {
	return crc32cWords(crc32cWords(-1, words[at]!, words[at + 1]!), words[at + 2]!, words[at + 3]!);
}

export function crcOfWords6(words: Int32Array, at: number): number {
	return crc32cWords(crcOfWords4(words, at), words[at + 4]!, words[at + 5]!);
}

export function crcOfWords8(words: Int32Array, at: number): number {
	return crc32cWords(crcOfWords6(words, at), words[at + 6]!, words[at + 7]!);
}

/** For keys that are hashes themselves. */
export function firstWord(words: Int32Array, at: number): number {
	return words[at]!;
}

function wordAt(bytes: Uint8Array, at: number): number {
	return bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24);
}

/** CityHash64 of 1 to 7 bytes, its low word. */
function shortHash(bytes: Uint8Array, start: number, size: number): number {
	if (size >= 4) {
		const first = wordAt(bytes, start);
		const low = (size + (first << 3)) | 0;
		// the shift leaves the three lowest bits free, so only a size above 7 could carry
		return hash128to64(low, first >>> 29, wordAt(bytes, start + size - 4), 0);
	}
	const yLow = mul(bytes[start]! + (bytes[start + (size >> 1)]! << 8), 0, 0x2f90404f, 0x9ae16a3b);
	const yHigh = high;
	const zLow = mul(size + (bytes[start + size - 1]! << 2), 0, 0x509e6557, 0xc949d7c7);
	const mixed = xorShift(zLow ^ yLow, high ^ yHigh, 47);
	return mul(mixed, high, 0x2f90404f, 0x9ae16a3b);
}

/**
 * The hash of strings in tables, as the variant with SSE 4.2 has it: CRC-32C over whole 64-bit words, and once more over the last
 * eight bytes.
 */
export function bytesHash(bytes: Uint8Array, start: number, end: number): number {
	const size = end - start;
	if (size < 8) return size === 0 ? 0 : shortHash(bytes, start, size) | 0;
	let hash = -1;
	let at = start;
	do {
		hash = crc32cWords(hash, wordAt(bytes, at), wordAt(bytes, at + 4));
		at += 8;
	} while (at + 8 < end);
	return crc32cWords(hash, wordAt(bytes, end - 8), wordAt(bytes, end - 4)) | 0;
}

/** Better hashes, which Proton takes when it merges states that were grouped before. */
export function betterHashOfWords4(words: Int32Array, at: number): number {
	return hash128to64(words[at]!, words[at + 1]!, words[at + 2]!, words[at + 3]!) | 0;
}

export function betterHashOfWords8(words: Int32Array, at: number): number {
	const low = hash128to64(words[at]!, words[at + 1]!, words[at + 2]!, words[at + 3]!);
	const lowTop = high;
	const next = hash128to64(words[at + 4]!, words[at + 5]!, words[at + 6]!, words[at + 7]!);
	return hash128to64(low, lowTop, next, high) | 0;
}

const city = new Int32Array(2);
export function betterBytesHash(bytes: Uint8Array, start: number, end: number): number {
	cityHash64Into(bytes, start, end, city, 0);
	return city[0]!;
}
