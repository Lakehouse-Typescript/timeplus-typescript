/** Cyclic redundancy checks: CRC-32, CRC-32C and CRC-64, and the weak hash that Proton builds from CRC-32C. */
import { nodeModule } from "../node.ts";
import { type HashInto, viewOf } from "./words.ts";

/** Eight tables of 256 words: table `k` moves a byte past `k` more bytes. */
function makeTables(polynomial: number): Int32Array {
	const tables = new Int32Array(8 * 256);
	for (let i = 0; i < 256; i++) {
		let c = i;
		for (let k = 0; k < 8; k++) c = c & 1 ? polynomial ^ (c >>> 1) : c >>> 1;
		tables[i] = c;
	}
	for (let i = 256; i < tables.length; i++) {
		const c = tables[i - 256]!;
		tables[i] = tables[c & 255]! ^ (c >>> 8);
	}
	return tables;
}

const ieee = makeTables(0xedb88320);
const castagnoli = makeTables(0x82f63b78);

function crcWords(tables: Int32Array, crc: number, low: number, high: number): number {
	const c = crc ^ low;
	return (
		tables[0x700 + (c & 255)]! ^
		tables[0x600 + ((c >>> 8) & 255)]! ^
		tables[0x500 + ((c >>> 16) & 255)]! ^
		tables[0x400 + (c >>> 24)]! ^
		tables[0x300 + (high & 255)]! ^
		tables[0x200 + ((high >>> 8) & 255)]! ^
		tables[0x100 + ((high >>> 16) & 255)]! ^
		tables[high >>> 24]!
	);
}

function crcBytes(tables: Int32Array, crc: number, bytes: Uint8Array, start: number, end: number): number {
	let p = start;
	if (end - p >= 16) {
		const view = viewOf(bytes);
		for (; p + 8 <= end; p += 8) crc = crcWords(tables, crc, view.getInt32(p, true), view.getInt32(p + 4, true));
	}
	for (; p < end; p++) crc = tables[(crc ^ bytes[p]!) & 255]! ^ (crc >>> 8);
	return crc;
}

/** CRC-32 as in zlib. `crc` is the result for the bytes before. */
export function crc32(bytes: Uint8Array, start = 0, end: number = bytes.length, crc = 0): number {
	const zlib = end - start >= 512 ? nodeModule("node:zlib") : undefined;
	if (zlib?.crc32) return zlib.crc32(start === 0 && end === bytes.length ? bytes : bytes.subarray(start, end), crc);
	return ~crcBytes(ieee, ~crc, bytes, start, end) >>> 0;
}

/** CRC-32 that starts with 0 and is not inverted at the end, as SQL's `crc32_ieee`. */
export function crc32Ieee(bytes: Uint8Array, start = 0, end: number = bytes.length): number {
	return crcBytes(ieee, 0, bytes, start, end) >>> 0;
}

/** CRC-32C as in Kafka, iSCSI and snappy. `crc` is the result for the bytes before. */
export function crc32c(bytes: Uint8Array, start = 0, end: number = bytes.length, crc = 0): number {
	return ~crcBytes(castagnoli, ~crc, bytes, start, end) >>> 0;
}

/** Goes on with a CRC-32C over bytes, without the inversions at the start and the end. */
export function crc32cUpdate(crc: number, bytes: Uint8Array, start: number, end: number): number {
	return crcBytes(castagnoli, crc, bytes, start, end);
}

/** One step over a 64-bit number, as the `crc32` instruction of x86 does it. Nothing is inverted. */
export function crc32cWords(crc: number, low: number, high: number): number {
	return crcWords(castagnoli, crc, low, high);
}

/** Mixes the bytes of a string into a weak hash. */
export function weakHashBytes(hash: number, bytes: Uint8Array, start: number, end: number): number {
	const size = end - start;
	let low = 0;
	let high = size << 24;
	if (size < 8) {
		for (let i = 0; i < size; i++) {
			if (i < 4) low |= bytes[start + i]! << (8 * i);
			else high |= bytes[start + i]! << (8 * i - 32);
		}
		return crcWords(castagnoli, hash, low, high);
	}
	const view = viewOf(bytes);
	let p = start;
	for (; p + 8 <= end; p += 8) hash = crcWords(castagnoli, hash, view.getInt32(p, true), view.getInt32(p + 4, true));
	const rest = end - p;
	if (rest === 0) return hash;
	// The last bytes stay at the top of the word, and their number goes to its lowest byte.
	low = view.getInt32(end - 8, true);
	high = view.getInt32(end - 4, true);
	if (rest <= 4) {
		low = 0;
		high &= -1 << (8 * (4 - rest));
	} else low &= -1 << (8 * (8 - rest));
	return crcWords(castagnoli, hash, low | rest, high);
}

/** Tables of CRC-64/ECMA with the low and with the high words. Like those above, table `k` moves a byte past `k` more bytes. */
const crc64Low = new Int32Array(8 * 256);
const crc64High = new Int32Array(8 * 256);
for (let i = 0; i < 256; i++) {
	let low = i;
	let high = 0;
	for (let k = 0; k < 8; k++) {
		const bit = low & 1;
		low = (low >>> 1) | (high << 31);
		high >>>= 1;
		if (bit) {
			low ^= 0xd7870f42;
			high ^= 0xc96c5795;
		}
	}
	crc64Low[i] = low;
	crc64High[i] = high;
}
for (let i = 256; i < crc64Low.length; i++) {
	const low = crc64Low[i - 256]!;
	const high = crc64High[i - 256]!;
	crc64Low[i] = crc64Low[low & 255]! ^ ((low >>> 8) | (high << 24));
	crc64High[i] = crc64High[low & 255]! ^ (high >>> 8);
}

/** The words of one of the tables for the eight bytes of `a` and `b`. */
const crc64Words = (table: Int32Array, a: number, b: number): number =>
	table[0x700 + (a & 255)]! ^
	table[0x600 + ((a >>> 8) & 255)]! ^
	table[0x500 + ((a >>> 16) & 255)]! ^
	table[0x400 + (a >>> 24)]! ^
	table[0x300 + (b & 255)]! ^
	table[0x200 + ((b >>> 8) & 255)]! ^
	table[0x100 + ((b >>> 16) & 255)]! ^
	table[b >>> 24]!;

/** CRC-64/ECMA from the state in `out[at]` and `out[at + 1]`, without inversions. */
export function crc64Update(bytes: Uint8Array, start: number, end: number, out: Int32Array, at: number): void {
	let low = out[at]!;
	let high = out[at + 1]!;
	let p = start;
	if (end - p >= 16) {
		const view = viewOf(bytes);
		for (; p + 8 <= end; p += 8) {
			const a = low ^ view.getInt32(p, true);
			const b = high ^ view.getInt32(p + 4, true);
			low = crc64Words(crc64Low, a, b);
			high = crc64Words(crc64High, a, b);
		}
	}
	for (; p < end; p++) {
		const entry = (low ^ bytes[p]!) & 255;
		low = crc64Low[entry]! ^ ((low >>> 8) | (high << 24));
		high = crc64High[entry]! ^ (high >>> 8);
	}
	out[at] = low;
	out[at + 1] = high;
}

/** CRC-64 as SQL's `crc64`: it starts with 0 and is not inverted. */
export const crc64Into: HashInto = (bytes, start, end, out, at) => {
	out[at] = 0;
	out[at + 1] = 0;
	crc64Update(bytes, start, end, out, at);
};
