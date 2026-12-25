/** Blocks of LZ4: a fast compressor, a thorough one, and the decompressor. */
import { viewOf } from "../hash/words.ts";
import { type Kernels, kernels } from "../kernels/index.ts";

/** Matches are at least 4 bytes long and at most 64 KB back. */
const MIN_MATCH = 4;
const MAX_DISTANCE = 0xffff;
/** The last match starts at least 12 bytes before the end, and the last 5 bytes are always literals. */
const MATCH_LIMIT = 12;
const LAST_LITERALS = 5;

/** Blocks of these sizes go through a kernel. For smaller ones it is not worth it, larger ones would take a lot of memory. */
const LEAST_FOR_KERNEL = 256;
const LEAST_TO_COMPRESS = 1024;
const MOST_FOR_KERNEL = 1 << 24;
/** What the kernel may write or read behind the end. */
const SPARE = 32;
/** Bytes that the kernel needs to remember where it has seen what. */
const TABLE = 1 << 15;
/** The same for the one that searches longer. */
const HIGH_TABLES = (1 << 18) + 16;

/** The most bytes that {@link lz4Compress} can write for so many bytes. */
export function lz4Bound(size: number): number {
	return size + Math.floor(size / 255) + 16;
}

/** Gives false for bytes that are no valid block of this size. */
function decodeInKernel(
	{ run, bytes }: Kernels,
	source: Uint8Array,
	start: number,
	end: number,
	out: Uint8Array,
	at: number,
	limit: number,
): boolean {
	const size = limit - at;
	const from = size + SPARE;
	const memory = bytes(from + end - start + SPARE);
	memory.set(source.subarray(start, end), from);
	if (run.lz4_decode(from, from + end - start, 0, size) !== size) return false;
	out.set(memory.subarray(0, size), at);
	return true;
}

/**
 * Decompresses `source[start, end)` to `out[at, limit)`, which must become exactly full. Matches may reach back to `out[floor]`. Gives false for
 * bytes that are no valid block.
 */
export function lz4DecompressInto(
	source: Uint8Array,
	start: number,
	end: number,
	out: Uint8Array,
	at: number,
	limit: number,
	floor: number = at,
): boolean {
	const quick = floor === at && limit - at >= LEAST_FOR_KERNEL && limit - at <= MOST_FOR_KERNEL ? kernels() : undefined;
	if (quick && decodeInKernel(quick, source, start, end, out, at, limit)) return true;
	return lz4Decode(source, start, end, out, at, limit, floor) === limit;
}

/** As {@link lz4DecompressInto}, but the output may stay shorter. Gives the end of the output, or -1 for bytes that are no valid block. */
export function lz4Decode(
	source: Uint8Array,
	start: number,
	end: number,
	out: Uint8Array,
	at: number,
	limit: number,
	floor: number,
): number {
	const from = new DataView(source.buffer, source.byteOffset, source.byteLength);
	const to = new DataView(out.buffer, out.byteOffset, out.byteLength);
	// Up to these places whole words can be copied without a look at the end of the arrays.
	const safeSource = source.length - 32;
	const safeOut = limit - 32;
	let p = start;
	let o = at;
	while (p < end) {
		const token = source[p++]!;
		let length = token >>> 4;
		// Most sequences are short: then a fixed number of bytes is copied, of which some are too many.
		if (length < 15 && (token & 15) < 15 && p <= safeSource && o <= safeOut) {
			to.setInt32(o, from.getInt32(p, true), true);
			to.setInt32(o + 4, from.getInt32(p + 4, true), true);
			if (length > 8) {
				to.setInt32(o + 8, from.getInt32(p + 8, true), true);
				to.setInt32(o + 12, from.getInt32(p + 12, true), true);
			}
			p += length;
			o += length;
			if (p + 2 > end) return p === end ? o : -1;
			const distance = from.getUint16(p, true);
			p += 2;
			const m = o - distance;
			length = (token & 15) + MIN_MATCH;
			if (distance === 0 || m < floor) return -1;
			if (distance >= 8) {
				to.setInt32(o, to.getInt32(m, true), true);
				to.setInt32(o + 4, to.getInt32(m + 4, true), true);
				if (length > 8) {
					to.setInt32(o + 8, to.getInt32(m + 8, true), true);
					to.setInt32(o + 12, to.getInt32(m + 12, true), true);
					if (length > 16) to.setInt16(o + 16, to.getInt16(m + 16, true), true);
				}
			} else for (let i = 0; i < length; i++) out[o + i] = out[m + i]!;
			o += length;
			continue;
		}
		if (length === 15) {
			let more = 255;
			while (more === 255) {
				if (p >= end) return -1;
				more = source[p++]!;
				length += more;
			}
		}
		if (length > 0) {
			const stop = o + length;
			if (stop > limit || p + length > end) return -1;
			if (length <= 32 && p <= safeSource && o <= safeOut) {
				to.setInt32(o, from.getInt32(p, true), true);
				to.setInt32(o + 4, from.getInt32(p + 4, true), true);
				to.setInt32(o + 8, from.getInt32(p + 8, true), true);
				to.setInt32(o + 12, from.getInt32(p + 12, true), true);
				if (length > 16) {
					to.setInt32(o + 16, from.getInt32(p + 16, true), true);
					to.setInt32(o + 20, from.getInt32(p + 20, true), true);
					to.setInt32(o + 24, from.getInt32(p + 24, true), true);
					to.setInt32(o + 28, from.getInt32(p + 28, true), true);
				}
			} else if (length < 64) for (let i = 0; i < length; i++) out[o + i] = source[p + i]!;
			else out.set(source.subarray(p, p + length), o);
			p += length;
			o = stop;
		}
		if (p >= end) return o;
		if (p + 2 > end) return -1;
		const distance = source[p]! | (source[p + 1]! << 8);
		p += 2;
		length = (token & 15) + MIN_MATCH;
		if (length === 15 + MIN_MATCH) {
			let more = 255;
			while (more === 255) {
				if (p >= end) return -1;
				more = source[p++]!;
				length += more;
			}
		}
		const stop = o + length;
		let m = o - distance;
		if (distance === 0 || m < floor || stop > limit) return -1;
		if (distance >= 8 && stop <= safeOut) {
			to.setInt32(o, to.getInt32(m, true), true);
			to.setInt32(o + 4, to.getInt32(m + 4, true), true);
			to.setInt32(o + 8, to.getInt32(m + 8, true), true);
			to.setInt32(o + 12, to.getInt32(m + 12, true), true);
			for (o += 16, m += 16; o < stop; o += 8, m += 8) {
				to.setInt32(o, to.getInt32(m, true), true);
				to.setInt32(o + 4, to.getInt32(m + 4, true), true);
			}
			o = stop;
		} else if (distance === 1 && length > 16) {
			out.fill(out[m]!, o, stop);
			o = stop;
		} else while (o < stop) out[o++] = out[m++]!;
	}
	return o;
}

/** Blocks with fewer bytes find their matches by a hash of 4 bytes, all others by one of 5 bytes and with half as many slots. */
const LARGE_BLOCK = 0x10000 + MATCH_LIMIT - 1;
const table = new Int32Array(1 << 13);
/** Positions in the table count from here, so that it need not be cleared for each block. */
let tableBase = 0;

/** The low and the high word of 889523592379, by which 5 bytes are multiplied. */
const PRIME_LOW = 0x1bbcdcbb;
const PRIME_HIGH = 0xcf;

const hashSmall = (word: number): number => Math.imul(word, 0x9e3779b1) >>> 19;

/** The top 12 of 64 bits of the product of the prime and of 5 bytes, which are the high bytes of the other factor. `rest` has the last 4 of them. */
function hashLarge(first: number, rest: number): number {
	const low = first << 8;
	const carry = Math.imul(low, PRIME_LOW >>> 16) + (Math.imul(low, PRIME_LOW & 0xffff) >>> 16);
	return (Math.imul(rest, PRIME_LOW) + (Math.imul(low, PRIME_HIGH) << 16) + carry) >>> 20;
}

function writeLength(out: Uint8Array, o: number, length: number): number {
	for (; length >= 255; length -= 255) out[o++] = 255;
	out[o++] = length;
	return o;
}

/** Writes one sequence: literals and then a match, which is left out at the end of a block (length 0). */
function writeSequence(
	source: Uint8Array,
	from: DataView,
	anchor: number,
	literals: number,
	distance: number,
	length: number,
	out: Uint8Array,
	to: DataView,
	o: number,
): number {
	const extra = length === 0 ? 0 : length - MIN_MATCH;
	out[o++] = (Math.min(literals, 15) << 4) | Math.min(extra, 15);
	if (literals >= 15) o = writeLength(out, o, literals - 15);
	if (literals <= 16 && anchor + 16 <= source.length && o + 16 <= out.length) {
		to.setInt32(o, from.getInt32(anchor, true), true);
		to.setInt32(o + 4, from.getInt32(anchor + 4, true), true);
		to.setInt32(o + 8, from.getInt32(anchor + 8, true), true);
		to.setInt32(o + 12, from.getInt32(anchor + 12, true), true);
	} else if (literals < 64) for (let i = 0; i < literals; i++) out[o + i] = source[anchor + i]!;
	else out.set(source.subarray(anchor, anchor + literals), o);
	o += literals;
	if (length === 0) return o;
	out[o] = distance;
	out[o + 1] = distance >>> 8;
	o += 2;
	if (extra >= 15) o = writeLength(out, o, extra - 15);
	return o;
}

/** The end of the bytes from `p` that are the same as those from `m`. */
function matchEnd(from: DataView, p: number, m: number, limit: number): number {
	while (p + 4 <= limit) {
		const different = from.getInt32(p, true) ^ from.getInt32(m, true);
		if (different !== 0) return p + ((31 - Math.clz32(different & -different)) >>> 3);
		p += 4;
		m += 4;
	}
	while (p < limit && from.getUint8(p) === from.getUint8(m)) {
		p++;
		m++;
	}
	return p;
}

/**
 * Compresses `source[start, end)` to `out` from `at`, which needs {@link lz4Bound} bytes of room, and gives the end of the output. Writes the
 * same bytes as `LZ4_compress_default` of the C library on 64-bit machines.
 */
export function lz4CompressInto(source: Uint8Array, start: number, end: number, out: Uint8Array, at: number): number {
	const size = end - start;
	const quick = size >= LEAST_TO_COMPRESS && size <= MOST_FOR_KERNEL ? kernels() : undefined;
	return quick ? compressInKernel(quick, source, start, end, out, at) : compressSlowly(source, start, end, out, at);
}

/** With `attempts` it searches longer. */
function compressInKernel(
	{ run, bytes }: Kernels,
	source: Uint8Array,
	start: number,
	end: number,
	out: Uint8Array,
	at: number,
	attempts = 0,
): number {
	const begin = attempts > 0 ? HIGH_TABLES : TABLE;
	const from = begin + lz4Bound(end - start) + SPARE;
	const memory = bytes(from + end - start + SPARE);
	memory.set(source.subarray(start, end), from);
	const stop =
		attempts > 0 ? run.lz4_encode_high(from, from + end - start, 0, begin, attempts) : run.lz4_encode(from, from + end - start, 0, begin);
	out.set(memory.subarray(begin, stop), at);
	return at + stop - begin;
}

function compressSlowly(source: Uint8Array, start: number, end: number, out: Uint8Array, at: number): number {
	const from = viewOf(source);
	const to = new DataView(out.buffer, out.byteOffset, out.byteLength);
	const size = end - start;
	let o = at;
	let anchor = start;
	if (size <= MATCH_LIMIT) return writeSequence(source, from, anchor, size, 0, 0, out, to, o);
	const small = size < LARGE_BLOCK;
	if (tableBase + size > 0x7fff0000) {
		table.fill(0);
		tableBase = 0;
	}
	const base = tableBase - start;
	tableBase += size;
	const limit = end - MATCH_LIMIT + 1;
	const matchLimit = end - LAST_LITERALS;
	let p = start;
	let word = from.getInt32(p, true);
	table[small ? hashSmall(word) : hashLarge(word & 0xff, from.getInt32(p + 1, true))] = p + base;
	p++;
	search: while (true) {
		// Bytes without matches are skipped faster and faster.
		let tries = 1 << 6;
		let next = p + 1;
		let m: number;
		while (true) {
			if (next > limit) break search;
			word = from.getInt32(p, true);
			const slot = small ? hashSmall(word) : hashLarge(word & 0xff, from.getInt32(p + 1, true));
			// A slot that was not used in this block means its first byte.
			m = Math.max(table[slot]! - base, start);
			table[slot] = p + base;
			if (from.getInt32(m, true) === word && p - m <= MAX_DISTANCE) break;
			p = next;
			next += tries++ >>> 6;
		}
		while (p > anchor && m > start && source[p - 1] === source[m - 1]) {
			p--;
			m--;
		}
		while (true) {
			const stop = matchEnd(from, p + MIN_MATCH, m + MIN_MATCH, matchLimit);
			o = writeSequence(source, from, anchor, p - anchor, p - m, stop - p, out, to, o);
			p = stop;
			anchor = p;
			if (p >= limit) break search;
			word = from.getInt32(p - 2, true);
			table[small ? hashSmall(word) : hashLarge(word & 0xff, from.getInt32(p - 1, true))] = p - 2 + base;
			// The next match may follow at once.
			word = from.getInt32(p, true);
			const slot = small ? hashSmall(word) : hashLarge(word & 0xff, from.getInt32(p + 1, true));
			m = Math.max(table[slot]! - base, start);
			table[slot] = p + base;
			if (from.getInt32(m, true) !== word || p - m > MAX_DISTANCE) break;
		}
		p++;
	}
	return writeSequence(source, from, anchor, end - anchor, 0, 0, out, to, o);
}

const HIGH_BITS = 15;
let heads: Int32Array | undefined;
let chain: Int32Array | undefined;

/** As {@link lz4CompressInto}, but searches longer for better matches: `level` is 1 to 12, and 0 means 9. */
export function lz4CompressHighInto(source: Uint8Array, start: number, end: number, out: Uint8Array, at: number, level = 0): number {
	const attempts = 1 << (level < 1 ? 8 : Math.min(level, 12) - 1);
	const quick = end - start >= LEAST_TO_COMPRESS && end - start <= MOST_FOR_KERNEL ? kernels() : undefined;
	return quick ? compressInKernel(quick, source, start, end, out, at, attempts) : compressHighSlowly(source, start, end, out, at, attempts);
}

function compressHighSlowly(source: Uint8Array, start: number, end: number, out: Uint8Array, at: number, attempts: number): number {
	const from = viewOf(source);
	const to = new DataView(out.buffer, out.byteOffset, out.byteLength);
	heads ??= new Int32Array(1 << HIGH_BITS);
	chain ??= new Int32Array(1 << 16);
	const first = heads.fill(-1);
	const before = chain;
	const lastMatch = end - MATCH_LIMIT;
	const matchLimit = end - LAST_LITERALS;
	let next = start;
	let found = 0;
	/** The length of the best match at `p`; its place goes to `found`. */
	const search = (p: number, least: number): number => {
		for (; next <= p; next++) {
			const slot = Math.imul(from.getInt32(next, true), 0x9e3779b1) >>> (32 - HIGH_BITS);
			before[next & 0xffff] = first[slot]!;
			first[slot] = next;
		}
		const word = from.getInt32(p, true);
		let best = least;
		let m = before[p & 0xffff]!;
		for (let left = attempts; left > 0 && m >= start && p - m <= MAX_DISTANCE; left--) {
			if (p + best < matchLimit && source[m + best] === source[p + best] && from.getInt32(m, true) === word) {
				const length = matchEnd(from, p + MIN_MATCH, m + MIN_MATCH, matchLimit) - p;
				if (length > best) {
					best = length;
					found = m;
				}
			}
			const older = before[m & 0xffff]!;
			if (older >= m) break;
			m = older;
		}
		return best;
	};
	let o = at;
	let anchor = start;
	let p = start;
	while (p <= lastMatch) {
		let length = search(p, MIN_MATCH - 1);
		if (length < MIN_MATCH) {
			p++;
			continue;
		}
		let m = found;
		// A longer match one byte later is worth a literal.
		while (p + 1 <= lastMatch) {
			const longer = search(p + 1, length);
			if (longer <= length) break;
			p++;
			length = longer;
			m = found;
		}
		o = writeSequence(source, from, anchor, p - anchor, p - m, length, out, to, o);
		p += length;
		anchor = p;
	}
	return writeSequence(source, from, anchor, end - anchor, 0, 0, out, to, o);
}
