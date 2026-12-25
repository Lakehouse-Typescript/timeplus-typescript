/** The decompressor of Zstandard. */
import { XxHash64 } from "../hash/xx.ts";
import { type ByteTransform, OutputWindow, PendingInput } from "./transform.ts";
import {
	type CodeKind,
	corrupted,
	highBit,
	literalLengths,
	matchLengths,
	offsets,
	spreadSymbols,
	ZSTD_BLOCK_MAX,
	ZSTD_MAGIC,
	ZstdError,
} from "./zstd-tables.ts";

/** Bytes in front of and behind the data in the buffers below, so that whole words can be read and written at the ends. */
const MARGIN = 32;

/** The compressed block, copied here so that reads near its ends stay inside of an array. */
const block = new Uint8Array(MARGIN + ZSTD_BLOCK_MAX + MARGIN);
const blockView = new DataView(block.buffer);
const literals = new Uint8Array(ZSTD_BLOCK_MAX + MARGIN);
const literalsView = new DataView(literals.buffer);

const counts = new Int16Array(256);
const spread = new Uint8Array(1 << 9);
const nextState = new Uint16Array(256);
let countsLog = 0;
let countsSymbols = 0;

/** Reads the counts of symbols that describe a table, and gives the place behind them. */
function readCounts(p: number, end: number, maxSymbol: number, maxLog: number): number {
	const last = end * 8;
	let bit = p * 8;
	const read = (bits: number): number => {
		const value = (blockView.getInt32(bit >> 3, true) >>> (bit & 7)) & ((1 << bits) - 1);
		bit += bits;
		return value;
	};
	countsLog = read(4) + 5;
	if (countsLog > maxLog) corrupted();
	let left = 1 << countsLog;
	let symbol = 0;
	while (left > 0) {
		if (symbol > maxSymbol || bit > last) corrupted();
		const bits = highBit(left + 1) + 1;
		let value = read(bits);
		const lowMask = (1 << (bits - 1)) - 1;
		const short = (1 << bits) - 1 - (left + 1);
		if ((value & lowMask) < short) {
			bit--;
			value &= lowMask;
		} else if (value > lowMask) value -= short;
		const count = value - 1;
		left -= Math.abs(count);
		counts[symbol++] = count;
		if (count === 0) {
			let zeros = 3;
			while (zeros === 3) {
				if (bit > last) corrupted();
				zeros = read(2);
				if (symbol + zeros > maxSymbol + 1) corrupted();
				for (let i = 0; i < zeros; i++) counts[symbol++] = 0;
			}
		}
	}
	const next = (bit + 7) >> 3;
	if (left < 0 || next > end) corrupted();
	countsSymbols = symbol;
	return next;
}

/** The table for one kind of code: for each state the value without its extra bits, and how to go on from there. */
interface SequenceTable {
	log: number;
	bases: Int32Array;
	/** The start of the next state, `<< 16` the bits to add to it, and `<< 24` the extra bits of the value. */
	steps: Int32Array;
}

function newSequenceTable(kind: CodeKind): SequenceTable {
	return { log: -1, bases: new Int32Array(1 << kind.maxLog), steps: new Int32Array(1 << kind.maxLog) };
}

function buildSequenceTable(table: SequenceTable, kind: CodeKind, from: Int16Array, symbols: number, log: number): void {
	spreadSymbols(from, symbols, log, spread);
	for (let s = 0; s < symbols; s++) nextState[s] = Math.abs(from[s]!);
	const size = 1 << log;
	for (let state = 0; state < size; state++) {
		const symbol = spread[state]!;
		const next = nextState[symbol]!++;
		const bits = log - highBit(next);
		table.bases[state] = kind.bases[symbol]!;
		table.steps[state] = ((next << bits) - size) | (bits << 16) | (kind.bits[symbol]! << 24);
	}
	table.log = log;
}

/** Bits of a backward stream, for parts where speed does not matter. Bits before the start of the stream are zeros. */
class BackwardBits {
	readonly #start: number;
	left: number;

	constructor(start: number, end: number) {
		const last = end > start ? block[end - 1]! : 0;
		if (last === 0) corrupted();
		this.#start = start * 8;
		this.left = (end - start - 1) * 8 + highBit(last);
	}

	read(bits: number): number {
		this.left -= bits;
		let value = 0;
		for (let i = bits - 1; i >= 0; i--) {
			const bit = this.left + i;
			value = (value << 1) | (bit < 0 ? 0 : (block[(this.#start + bit) >> 3]! >> (bit & 7)) & 1);
		}
		return value;
	}
}

const weights = new Uint8Array(256);

/** The tables and offsets that blocks of one frame hand on to the next block. */
export class ZstdBlocks {
	/** For each 11 bits (or `#huffmanLog`): the symbol, and `<< 8` the length of its code. */
	readonly #huffman = new Uint16Array(1 << 11);
	#huffmanLog = 0;
	readonly #lengths = newSequenceTable(literalLengths);
	readonly #matches = newSequenceTable(matchLengths);
	readonly #offsets = newSequenceTable(offsets);
	#offset1 = 1;
	#offset2 = 4;
	#offset3 = 8;
	/** Number of literals of the current block. */
	#literalCount = 0;

	/** Starts a new frame. */
	reset(): void {
		this.#huffmanLog = 0;
		this.#lengths.log = -1;
		this.#matches.log = -1;
		this.#offsets.log = -1;
		this.#offset1 = 1;
		this.#offset2 = 4;
		this.#offset3 = 8;
	}

	/**
	 * Decompresses a block of `size` bytes to `out` from `o`, and gives the end of the output. Matches may reach back to `out[floor]`, and the
	 * output may go up to `out[limit]`.
	 */
	decode(source: Uint8Array, start: number, size: number, out: Uint8Array, o: number, limit: number, floor: number): number {
		if (size > ZSTD_BLOCK_MAX || size < 2) corrupted();
		block.set(source.subarray(start, start + size), MARGIN);
		block.fill(0, MARGIN + size, MARGIN + size + 8);
		const end = MARGIN + size;
		return this.#sequences(this.#readLiterals(MARGIN, end), end, out, o, limit, floor);
	}

	/** Reads the section of literals and gives the place behind it. */
	#readLiterals(p: number, end: number): number {
		const head = blockView.getInt32(p, true);
		const kind = head & 3;
		const format = (head >> 2) & 3;
		if (kind < 2) {
			const headSize = format === 1 ? 2 : format === 3 ? 3 : 1;
			const size = format === 1 ? (head >> 4) & 0xfff : format === 3 ? (head >> 4) & 0xfffff : (head >> 3) & 0x1f;
			p += headSize;
			if (size > ZSTD_BLOCK_MAX || p + (kind === 0 ? size : 1) > end) corrupted();
			this.#literalCount = size;
			if (kind === 0) {
				literals.set(block.subarray(p, p + size));
				return p + size;
			}
			literals.fill(block[p]!, 0, size);
			return p + 1;
		}
		const sizeBits = format < 2 ? 10 : format === 2 ? 14 : 18;
		const size = (head >>> 4) & ((1 << sizeBits) - 1);
		const packed = Math.floor(((head >>> 4) + (block[p + 4]! & 0xff) * 2 ** 28) / 2 ** sizeBits) & ((1 << sizeBits) - 1);
		p += format < 2 ? 3 : format + 2;
		const next = p + packed;
		if (next > end || size > ZSTD_BLOCK_MAX) corrupted();
		this.#literalCount = size;
		if (kind === 2) p = this.#readHuffman(p, next);
		else if (this.#huffmanLog === 0) corrupted();
		if (format === 0) this.#huffmanStream(p, next, 0, size);
		else this.#huffmanStreams(p, next, size);
		return next;
	}

	/** Reads the lengths of Huffman codes and makes the table from them. */
	#readHuffman(p: number, end: number): number {
		if (p >= end) corrupted();
		const head = block[p++]!;
		let count = 0;
		let next: number;
		if (head >= 128) {
			count = head - 127;
			next = p + ((count + 1) >> 1);
			if (next > end) corrupted();
			for (let i = 0; i < count; i++) weights[i] = i & 1 ? block[p + (i >> 1)]! & 15 : block[p + (i >> 1)]! >> 4;
		} else {
			next = p + head;
			if (next > end) corrupted();
			const from = readCounts(p, next, 255, 6);
			const log = countsLog;
			const size = 1 << log;
			spreadSymbols(counts, countsSymbols, log, spread);
			for (let s = 0; s < countsSymbols; s++) nextState[s] = Math.abs(counts[s]!);
			const steps = new Uint16Array(size);
			for (let state = 0; state < size; state++) {
				const value = nextState[spread[state]!]!++;
				const bits = log - highBit(value);
				steps[state] = ((value << bits) - size) | (bits << 8);
			}
			const bits = new BackwardBits(from, next);
			let now = bits.read(log);
			let other = bits.read(log);
			// Two states take turns. The stream ends when it has not enough bits for the next one.
			for (;;) {
				if (count >= 254) corrupted();
				weights[count++] = spread[now]!;
				const step = steps[now]!;
				const following = (step & 0xff) + bits.read(step >> 8);
				if (bits.left < 0) {
					weights[count++] = spread[other]!;
					break;
				}
				now = other;
				other = following;
			}
		}
		this.#buildHuffman(count);
		return next;
	}

	#buildHuffman(count: number): void {
		let sum = 0;
		for (let i = 0; i < count; i++) {
			if (weights[i]! > 11) corrupted();
			sum += (1 << weights[i]!) >> 1;
		}
		if (sum === 0) corrupted();
		const log = highBit(sum) + 1;
		const rest = (1 << log) - sum;
		if (log > 11 || (rest & (rest - 1)) !== 0) corrupted();
		// The weight of the last symbol is what is missing to a power of two.
		weights[count++] = highBit(rest) + 1;
		const table = this.#huffman;
		let at = 0;
		for (let weight = 1; weight <= log; weight++) {
			const width = 1 << (weight - 1);
			for (let s = 0; s < count; s++) {
				if (weights[s] !== weight) continue;
				table.fill(s | ((log + 1 - weight) << 8), at, at + width);
				at += width;
			}
		}
		this.#huffmanLog = log;
	}

	/** Decodes one stream of Huffman codes to the literals from `o` to `stop`. */
	#huffmanStream(start: number, end: number, o: number, stop: number): void {
		const table = this.#huffman;
		const shift = 32 - this.#huffmanLog;
		const last = end > start ? block[end - 1]! : 0;
		if (last === 0) corrupted();
		let left = (end - start - 1) * 8 + highBit(last);
		while (o < stop) {
			if (left < 0) corrupted();
			let word = blockView.getInt32(start + (left >> 3) - 3, true) << (8 - (left & 7));
			let entry = table[word >>> shift]!;
			literals[o++] = entry;
			left -= entry >> 8;
			if (o < stop) {
				word <<= entry >> 8;
				entry = table[word >>> shift]!;
				literals[o++] = entry;
				left -= entry >> 8;
			}
		}
		if (left !== 0) corrupted();
	}

	/** Decodes four streams, side by side as far as they are equally long. */
	#huffmanStreams(p: number, end: number, size: number): void {
		const start1 = p + 6;
		const start2 = start1 + blockView.getUint16(p, true);
		const start3 = start2 + blockView.getUint16(p + 2, true);
		const start4 = start3 + blockView.getUint16(p + 4, true);
		const part = (size + 3) >> 2;
		if (start4 >= end || 3 * part > size) corrupted();
		const table = this.#huffman;
		const shift = 32 - this.#huffmanLog;
		const last1 = block[start2 - 1]!;
		const last2 = block[start3 - 1]!;
		const last3 = block[start4 - 1]!;
		const last4 = block[end - 1]!;
		if (last1 === 0 || last2 === 0 || last3 === 0 || last4 === 0) corrupted();
		let left1 = (start2 - start1 - 1) * 8 + highBit(last1);
		let left2 = (start3 - start2 - 1) * 8 + highBit(last2);
		let left3 = (start4 - start3 - 1) * 8 + highBit(last3);
		let left4 = (end - start4 - 1) * 8 + highBit(last4);
		const together = (size - 3 * part) & ~1;
		for (let o = 0; o < together; o += 2) {
			if ((left1 | left2 | left3 | left4) < 0) corrupted();
			let word1 = blockView.getInt32(start1 + (left1 >> 3) - 3, true) << (8 - (left1 & 7));
			let word2 = blockView.getInt32(start2 + (left2 >> 3) - 3, true) << (8 - (left2 & 7));
			let word3 = blockView.getInt32(start3 + (left3 >> 3) - 3, true) << (8 - (left3 & 7));
			let word4 = blockView.getInt32(start4 + (left4 >> 3) - 3, true) << (8 - (left4 & 7));
			const a1 = table[word1 >>> shift]!;
			const a2 = table[word2 >>> shift]!;
			const a3 = table[word3 >>> shift]!;
			const a4 = table[word4 >>> shift]!;
			literals[o] = a1;
			literals[o + part] = a2;
			literals[o + 2 * part] = a3;
			literals[o + 3 * part] = a4;
			word1 <<= a1 >> 8;
			word2 <<= a2 >> 8;
			word3 <<= a3 >> 8;
			word4 <<= a4 >> 8;
			const b1 = table[word1 >>> shift]!;
			const b2 = table[word2 >>> shift]!;
			const b3 = table[word3 >>> shift]!;
			const b4 = table[word4 >>> shift]!;
			literals[o + 1] = b1;
			literals[o + 1 + part] = b2;
			literals[o + 1 + 2 * part] = b3;
			literals[o + 1 + 3 * part] = b4;
			left1 -= (a1 >> 8) + (b1 >> 8);
			left2 -= (a2 >> 8) + (b2 >> 8);
			left3 -= (a3 >> 8) + (b3 >> 8);
			left4 -= (a4 >> 8) + (b4 >> 8);
		}
		this.#finishStream(start1, left1, together, part);
		this.#finishStream(start2, left2, part + together, 2 * part);
		this.#finishStream(start3, left3, 2 * part + together, 3 * part);
		this.#finishStream(start4, left4, 3 * part + together, size);
	}

	#finishStream(start: number, left: number, o: number, stop: number): void {
		const shift = 32 - this.#huffmanLog;
		for (; o < stop; o++) {
			if (left < 0) corrupted();
			const word = blockView.getInt32(start + (left >> 3) - 3, true) << (8 - (left & 7));
			const entry = this.#huffman[word >>> shift]!;
			literals[o] = entry;
			left -= entry >> 8;
		}
		if (left !== 0) corrupted();
	}

	/** Reads the table for one kind of code, or takes the default or the one of the last block. */
	#readTable(p: number, end: number, table: SequenceTable, kind: CodeKind, mode: number): number {
		switch (mode) {
			case 0:
				buildSequenceTable(table, kind, kind.defaults, kind.defaults.length, kind.defaultLog);
				return p;
			case 1: {
				const symbol = p < end ? block[p]! : 255;
				if (symbol >= kind.bases.length) corrupted();
				table.bases[0] = kind.bases[symbol]!;
				table.steps[0] = kind.bits[symbol]! << 24;
				table.log = 0;
				return p + 1;
			}
			case 2: {
				const next = readCounts(p, end, kind.bases.length - 1, kind.maxLog);
				buildSequenceTable(table, kind, counts, countsSymbols, countsLog);
				return next;
			}
			default:
				if (table.log < 0) corrupted();
				return p;
		}
	}

	/** Reads the sequences and carries them out: each copies some literals and then bytes from the output so far. */
	#sequences(p: number, end: number, out: Uint8Array, o: number, limit: number, floor: number): number {
		if (p >= end) corrupted();
		const literalCount = this.#literalCount;
		let count = block[p++]!;
		if (count >= 128) {
			if (count < 255) count = ((count - 128) << 8) + block[p++]!;
			else {
				count = blockView.getUint16(p, true) + 0x7f00;
				p += 2;
			}
		}
		let used = 0;
		if (count > 0) {
			const modes = block[p++]!;
			if ((modes & 3) !== 0) corrupted();
			p = this.#readTable(p, end, this.#lengths, literalLengths, modes >> 6);
			p = this.#readTable(p, end, this.#offsets, offsets, (modes >> 4) & 3);
			p = this.#readTable(p, end, this.#matches, matchLengths, (modes >> 2) & 3);

			const last = end > p ? block[end - 1]! : 0;
			if (last === 0) corrupted();
			const to = new DataView(out.buffer, out.byteOffset, out.byteLength);
			const safeOut = limit - MARGIN;
			const lengthBases = this.#lengths.bases;
			const lengthSteps = this.#lengths.steps;
			const matchBases = this.#matches.bases;
			const matchSteps = this.#matches.steps;
			const offsetBases = this.#offsets.bases;
			const offsetSteps = this.#offsets.steps;
			let offset1 = this.#offset1;
			let offset2 = this.#offset2;
			let offset3 = this.#offset3;

			// `left` is the number of unread bits. `word` has the next 24 bits or more at its top.
			let left = (end - p - 1) * 8 + highBit(last);
			let bits = this.#lengths.log;
			let word = blockView.getInt32(p + (left >> 3) - 3, true) << (8 - (left & 7));
			let lengthState = (word >>> 1) >>> (31 - bits);
			left -= bits;
			word <<= bits;
			bits = this.#offsets.log;
			let offsetState = (word >>> 1) >>> (31 - bits);
			left -= bits;
			bits = this.#matches.log;
			word = blockView.getInt32(p + (left >> 3) - 3, true) << (8 - (left & 7));
			let matchState = (word >>> 1) >>> (31 - bits);
			left -= bits;

			for (let i = count; ; ) {
				if (left < 0) corrupted();
				const offsetStep = offsetSteps[offsetState]!;
				const matchStep = matchSteps[matchState]!;
				const lengthStep = lengthSteps[lengthState]!;

				word = blockView.getInt32(p + (left >> 3) - 3, true) << (8 - (left & 7));
				bits = offsetStep >>> 24;
				let offset = offsetBases[offsetState]! >>> 0;
				if (bits > 24) {
					// Only for windows over 16 MB.
					offset += ((word >>> 8) << (bits - 24)) >>> 0;
					left -= 24;
					word = blockView.getInt32(p + (left >> 3) - 3, true) << (8 - (left & 7));
					bits -= 24;
				}
				offset += (word >>> 1) >>> (31 - bits);
				left -= bits;

				word = blockView.getInt32(p + (left >> 3) - 3, true) << (8 - (left & 7));
				bits = matchStep >>> 24;
				const match = matchBases[matchState]! + ((word >>> 1) >>> (31 - bits));
				left -= bits;
				bits = lengthStep >>> 24;
				if (bits > 0) {
					word = blockView.getInt32(p + (left >> 3) - 3, true) << (8 - (left & 7));
					left -= bits;
				}
				const length = lengthBases[lengthState]! + ((word >>> 1) >>> (31 - bits));

				if (offset > 3) {
					offset -= 3;
					offset3 = offset2;
					offset2 = offset1;
					offset1 = offset;
				} else {
					// One of the last offsets; without literals in front the first one makes no sense, so the numbers move on.
					if (length === 0) offset++;
					if (offset === 1) offset = offset1;
					else if (offset === 2) {
						offset = offset2;
						offset2 = offset1;
						offset1 = offset;
					} else {
						offset = offset === 3 ? offset3 : offset1 - 1;
						if (offset === 0) corrupted();
						offset3 = offset2;
						offset2 = offset1;
						offset1 = offset;
					}
				}

				let stop = o + length;
				if (used + length > literalCount) corrupted();
				if (stop + match > limit) throw new ZstdError("Destination buffer is too small");
				if (length > 0) {
					if (stop <= safeOut) {
						if (length <= 16) {
							to.setInt32(o, literalsView.getInt32(used, true), true);
							to.setInt32(o + 4, literalsView.getInt32(used + 4, true), true);
							to.setInt32(o + 8, literalsView.getInt32(used + 8, true), true);
							to.setInt32(o + 12, literalsView.getInt32(used + 12, true), true);
						} else {
							for (let from = used, at = o; at < stop; from += 8, at += 8) {
								to.setInt32(at, literalsView.getInt32(from, true), true);
								to.setInt32(at + 4, literalsView.getInt32(from + 4, true), true);
							}
						}
					} else for (let k = 0; k < length; k++) out[o + k] = literals[used + k]!;
					used += length;
					o = stop;
				}
				stop = o + match;
				let from = o - offset;
				if (from < floor) corrupted();
				if (offset >= 8 && stop <= safeOut) {
					to.setInt32(o, to.getInt32(from, true), true);
					to.setInt32(o + 4, to.getInt32(from + 4, true), true);
					for (o += 8, from += 8; o < stop; o += 8, from += 8) {
						to.setInt32(o, to.getInt32(from, true), true);
						to.setInt32(o + 4, to.getInt32(from + 4, true), true);
					}
					o = stop;
				} else if (offset === 1) {
					out.fill(out[from]!, o, stop);
					o = stop;
				} else while (o < stop) out[o++] = out[from++]!;

				if (--i === 0) break;
				word = blockView.getInt32(p + (left >> 3) - 3, true) << (8 - (left & 7));
				bits = (lengthStep >> 16) & 255;
				lengthState = (lengthStep & 0xffff) + ((word >>> 1) >>> (31 - bits));
				word <<= bits;
				left -= bits;
				bits = (matchStep >> 16) & 255;
				matchState = (matchStep & 0xffff) + ((word >>> 1) >>> (31 - bits));
				left -= bits;
				word = blockView.getInt32(p + (left >> 3) - 3, true) << (8 - (left & 7));
				bits = (offsetStep >> 16) & 255;
				offsetState = (offsetStep & 0xffff) + ((word >>> 1) >>> (31 - bits));
				left -= bits;
			}
			if (left !== 0) corrupted();
			this.#offset1 = offset1;
			this.#offset2 = offset2;
			this.#offset3 = offset3;
		} else if (p !== end) corrupted();
		const rest = literalCount - used;
		if (o + rest > limit) throw new ZstdError("Destination buffer is too small");
		out.set(literals.subarray(used, literalCount), o);
		return o + rest;
	}
}

interface FrameHeader {
	/** Number of bytes of the header, with the magic number. */
	size: number;
	/** How far back matches may reach. */
	window: number;
	/** Number of bytes of the content, or -1 if it is not said. */
	content: number;
	checksum: boolean;
	/** The bytes to skip behind the header if this is a frame without data. */
	skip?: number;
}

/** Sixteen magic numbers for frames that are to be skipped. */
const SKIPPED_MAGIC = 0x184d2a50;

/** Reads the header of a frame, or gives undefined if it is not there completely. */
export function readZstdHeader(source: Uint8Array, start: number, end: number): FrameHeader | undefined {
	if (end - start < 5) return undefined;
	const view = new DataView(source.buffer, source.byteOffset + start, end - start);
	const magic = view.getInt32(0, true);
	if ((magic & ~15) === SKIPPED_MAGIC) {
		if (end - start < 8) return undefined;
		return { size: 8, window: 0, content: 0, checksum: false, skip: view.getUint32(4, true) };
	}
	if (magic !== ZSTD_MAGIC) throw new ZstdError("Unknown frame descriptor");
	const flags = view.getUint8(4);
	const single = (flags & 32) !== 0;
	const contentSize = [single ? 1 : 0, 2, 4, 8][flags >> 6]!;
	const dictionarySize = [0, 1, 2, 4][flags & 3]!;
	const size = 5 + (single ? 0 : 1) + dictionarySize + contentSize;
	if (end - start < size) return undefined;
	if ((flags & 8) !== 0) throw new ZstdError("Unsupported frame parameter");
	let p = 5;
	let window = 0;
	if (!single) {
		const byte = view.getUint8(p++);
		if (byte >> 3 > 21) throw new ZstdError("Frame requires too much memory for decoding");
		const base = 2 ** (10 + (byte >> 3));
		window = base + (base / 8) * (byte & 7);
	}
	for (let i = 0; i < dictionarySize; i++) if (view.getUint8(p++) !== 0) throw new ZstdError("Dictionary mismatch");
	let content = -1;
	if (contentSize === 1) content = view.getUint8(p);
	else if (contentSize === 2) content = view.getUint16(p, true) + 256;
	else if (contentSize === 4) content = view.getUint32(p, true);
	else if (contentSize === 8) content = view.getUint32(p, true) + view.getUint32(p + 4, true) * 2 ** 32;
	return { size, window: single ? content : window, content, checksum: (flags & 4) !== 0 };
}

const sharedBlocks = new ZstdBlocks();
const checksum = new XxHash64();
const checksumWords = new Int32Array(2);

function checkSum(hash: XxHash64, source: Uint8Array, p: number): void {
	hash.finish(checksumWords, 0);
	const expected = source[p]! | (source[p + 1]! << 8) | (source[p + 2]! << 16) | (source[p + 3]! << 24);
	if (checksumWords[0] !== expected) throw new ZstdError("Restored data doesn't match checksum");
}

/** Decompresses all frames of `source[start, end)` to `out[at, limit)`, and gives the end of the output. */
export function zstdDecompressInto(source: Uint8Array, start: number, end: number, out: Uint8Array, at: number, limit: number): number {
	let p = start;
	let o = at;
	while (p < end) {
		// That is what the library says of garbage behind a frame.
		if (p > start && !startsLikeFrame(source, p, end)) throw new ZstdError("Src size is incorrect");
		const header = readZstdHeader(source, p, end);
		if (!header) throw new ZstdError("Src size is incorrect");
		p += header.size + (header.skip ?? 0);
		if (p > end) throw new ZstdError("Src size is incorrect");
		if (header.skip !== undefined) continue;
		const floor = o;
		sharedBlocks.reset();
		for (let last = false; !last; ) {
			if (p + 3 > end) throw new ZstdError("Src size is incorrect");
			const head = source[p]! | (source[p + 1]! << 8) | (source[p + 2]! << 16);
			p += 3;
			last = (head & 1) === 1;
			const size = head >> 3;
			const kind = (head >> 1) & 3;
			if (p + (kind === 1 ? 1 : size) > end) throw new ZstdError("Src size is incorrect");
			if (kind < 2 && o + size > limit) throw new ZstdError("Destination buffer is too small");
			if (kind === 0) {
				out.set(source.subarray(p, p + size), o);
				o += size;
				p += size;
			} else if (kind === 1) {
				out.fill(source[p++]!, o, o + size);
				o += size;
			} else if (kind === 2) {
				o = sharedBlocks.decode(source, p, size, out, o, limit, floor);
				p += size;
			} else corrupted();
		}
		if (header.content >= 0 && header.content !== o - floor) corrupted();
		if (header.checksum) {
			if (p + 4 > end) throw new ZstdError("Src size is incorrect");
			checksum.reset().update(out, floor, o);
			checkSum(checksum, source, p);
			p += 4;
		}
	}
	return o;
}

/** Whether the bytes that are there can be the start of a frame, before they are enough for a header. */
function startsLikeFrame(bytes: Uint8Array, start: number, end: number): boolean {
	const size = Math.min(end - start, 4);
	return [ZSTD_MAGIC, SKIPPED_MAGIC].some((magic) => {
		for (let i = 0; i < size; i++) {
			const mask = magic === SKIPPED_MAGIC && i === 0 ? 0xf0 : 0xff;
			if ((bytes[start + i]! & mask) !== ((magic >>> (8 * i)) & 255)) return false;
		}
		return true;
	});
}

/** Decompresses frames that come in parts. */
export class ZstdDecompressor implements ByteTransform {
	readonly #input = new PendingInput();
	readonly #window = new OutputWindow();
	readonly #blocks = new ZstdBlocks();
	readonly #hash = new XxHash64();
	readonly #maxWindow: number;
	#header: FrameHeader | undefined;
	#toSkip = 0;
	#content = 0;
	#lastBlock = false;

	/** `maxWindowLog` limits the memory for frames that look far back. */
	constructor(maxWindowLog = 31) {
		this.#maxWindow = 2 ** maxWindowLog;
	}

	push(chunk: Uint8Array): Uint8Array {
		this.#input.append(chunk);
		while (this.#step()) {}
		return this.#window.take();
	}

	finish(): Uint8Array {
		if (this.#header || this.#toSkip > 0 || this.#input.size > 0) throw new ZstdError("Src size is incorrect");
		return this.#window.take();
	}

	/** Does the next part of a frame if all its bytes are there. */
	#step(): boolean {
		const input = this.#input;
		const window = this.#window;
		if (this.#toSkip > 0) {
			const skipped = Math.min(this.#toSkip, input.size);
			input.start += skipped;
			this.#toSkip -= skipped;
			return skipped > 0;
		}
		const { bytes, start, end } = input;
		if (!this.#header) {
			if (!startsLikeFrame(bytes, start, end)) throw new ZstdError("Unknown frame descriptor");
			const header = readZstdHeader(bytes, start, end);
			if (!header) return false;
			input.start += header.size;
			if (header.skip !== undefined) {
				this.#toSkip = header.skip;
				return true;
			}
			if (header.window > this.#maxWindow) throw new ZstdError("Frame requires too much memory for decoding");
			this.#header = header;
			this.#content = 0;
			this.#lastBlock = false;
			this.#blocks.reset();
			this.#hash.reset();
			window.floor = window.end;
			return true;
		}
		const header = this.#header;
		if (this.#lastBlock) {
			if (header.checksum) {
				if (end - start < 4) return false;
				checkSum(this.#hash, bytes, start);
				input.start += 4;
			}
			if (header.content >= 0 && header.content !== this.#content) corrupted();
			this.#header = undefined;
			return true;
		}
		if (end - start < 3) return false;
		const head = bytes[start]! | (bytes[start + 1]! << 8) | (bytes[start + 2]! << 16);
		const size = head >> 3;
		const kind = (head >> 1) & 3;
		if (kind === 3 || size > Math.min(header.window, ZSTD_BLOCK_MAX)) corrupted();
		const packed = kind === 1 ? 1 : size;
		if (end - start < 3 + packed) return false;
		input.start += 3 + packed;
		window.reserve(ZSTD_BLOCK_MAX + MARGIN, header.window);
		const at = window.end;
		if (kind === 0) {
			window.bytes.set(bytes.subarray(start + 3, start + 3 + size), at);
			window.end += size;
		} else if (kind === 1) {
			window.bytes.fill(bytes[start + 3]!, at, at + size);
			window.end += size;
		} else {
			const floor = Math.max(window.floor, at - header.window);
			window.end = this.#blocks.decode(bytes, start + 3, size, window.bytes, at, window.bytes.length, floor);
		}
		this.#content += window.end - at;
		if (header.checksum) this.#hash.update(window.bytes, at, window.end);
		this.#lastBlock = (head & 1) === 1;
		return true;
	}
}
