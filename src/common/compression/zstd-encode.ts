/** A compressor for Zstandard. Its output is a bit larger than that of the reference library at the same level. */
import { XxHash64 } from "../hash/xx.ts";
import { huffmanLengths } from "./huffman.ts";
import type { ByteTransform } from "./transform.ts";
import { type CodeKind, highBit, literalLengths, matchLengths, offsets, spreadSymbols, ZSTD_BLOCK_MAX, ZSTD_MAGIC } from "./zstd-tables.ts";

const MIN_MATCH = 4;

/** Writes bits from the lowest to the highest of each byte. */
class BitWriter {
	out: Uint8Array;
	at = 0;
	#bits = 0;
	#count = 0;

	constructor(out: Uint8Array) {
		this.out = out;
	}

	/** Adds up to 16 bits; higher bits of the value are ignored. */
	add(value: number, count: number): void {
		this.#bits |= (value & ((1 << count) - 1)) << this.#count;
		this.#count += count;
		if (this.#count >= 16) {
			this.out[this.at] = this.#bits;
			this.out[this.at + 1] = this.#bits >>> 8;
			this.at += 2;
			this.#bits >>>= 16;
			this.#count -= 16;
		}
	}

	/** Adds up to 31 bits. */
	addLong(value: number, count: number): void {
		if (count > 16) {
			this.add(value, 16);
			this.add(value >>> 16, count - 16);
		} else this.add(value, count);
	}

	/** Fills the last byte with zeros. */
	flush(): void {
		for (; this.#count > 0; this.#count -= 8) {
			this.out[this.at++] = this.#bits;
			this.#bits >>>= 8;
		}
		this.#bits = 0;
		this.#count = 0;
	}

	/** Ends a stream that is read from its end: a single bit marks where it starts. */
	close(): void {
		this.add(1, 1);
		this.flush();
	}
}

/** Scales counts so that their sum is the size of a table. */
function normalize(counts: Uint32Array, symbols: number, total: number, log: number): Int16Array {
	const size = 1 << log;
	const scaled = new Int16Array(symbols);
	let sum = 0;
	let largest = 0;
	for (let s = 0; s < symbols; s++) {
		if (counts[s] === 0) continue;
		scaled[s] = Math.max(1, Math.round((counts[s]! * size) / total));
		sum += scaled[s]!;
		if (scaled[s]! > scaled[largest]!) largest = s;
	}
	while (sum > size) {
		for (let s = 0; s < symbols; s++) if (scaled[s]! > scaled[largest]!) largest = s;
		const less = Math.min(sum - size, Math.max(1, scaled[largest]! >> 2));
		scaled[largest]! -= less;
		sum -= less;
	}
	scaled[largest]! += size - sum;
	return scaled;
}

function tableLog(symbols: number, total: number, maxLog: number): number {
	const least = Math.min(highBit(total) + 1, highBit(symbols - 1) + 2);
	return Math.min(Math.max(highBit(total - 1) - 2, least, 5), maxLog);
}

/** Writes the counts that describe a table. */
function writeCounts(writer: BitWriter, counts: Int16Array, symbols: number, log: number): void {
	writer.add(log - 5, 4);
	let left = (1 << log) + 1;
	let threshold = 1 << log;
	let bits = log + 1;
	let afterZero = false;
	for (let s = 0; s < symbols && left > 1; ) {
		if (afterZero) {
			let zeros = 0;
			while (counts[s] === 0) {
				zeros++;
				s++;
			}
			for (; zeros >= 3; zeros -= 3) writer.add(3, 2);
			writer.add(zeros, 2);
		}
		const count = counts[s++]!;
		const short = 2 * threshold - 1 - left;
		left -= Math.abs(count);
		const value = count + 1 >= threshold ? count + 1 + short : count + 1;
		writer.add(value, value < short ? bits - 1 : bits);
		afterZero = count === 0;
		while (left < threshold) {
			bits--;
			threshold >>= 1;
		}
	}
	writer.flush();
}

/** A table to write symbols with finite state entropy. */
class StateTable {
	readonly log: number;
	readonly #states: Uint16Array;
	readonly #bits: Int32Array;
	readonly #first: Int32Array;

	constructor(counts: Int16Array, symbols: number, log: number) {
		const size = 1 << log;
		this.log = log;
		this.#states = new Uint16Array(size);
		this.#bits = new Int32Array(symbols);
		this.#first = new Int32Array(symbols);
		const spread = new Uint8Array(size);
		spreadSymbols(counts, symbols, log, spread);
		const at = new Int32Array(symbols);
		let total = 0;
		for (let s = 0; s < symbols; s++) {
			const count = Math.abs(counts[s]!);
			if (count === 0) continue;
			at[s] = total;
			this.#first[s] = total - count;
			const most = count === 1 ? log : log - highBit(count - 1);
			this.#bits[s] = (most << 16) - (count << most);
			total += count;
		}
		for (let i = 0; i < size; i++) this.#states[at[spread[i]!]!++] = size + i;
	}

	/** The state to start with, for the last symbol of the data. */
	start(symbol: number): number {
		const change = this.#bits[symbol]!;
		const bits = (change + (1 << 15)) >> 16;
		return this.#states[(((bits << 16) - change) >> bits) + this.#first[symbol]!]!;
	}

	/** Writes the bits that lead from the state of `symbol` to `state`, and gives the former. */
	write(writer: BitWriter, state: number, symbol: number): number {
		const bits = (state + this.#bits[symbol]!) >> 16;
		writer.add(state, bits);
		return this.#states[(state >> bits) + this.#first[symbol]!]!;
	}

	end(writer: BitWriter, state: number): void {
		writer.add(state, this.log);
	}
}

const defaultTables = new Map<CodeKind, StateTable>();

/** Bits that symbols take with a table of these counts. */
function cost(counts: Uint32Array, symbols: number, scaled: Int16Array, log: number): number {
	let bits = 0;
	for (let s = 0; s < symbols; s++) {
		if (counts[s] === 0) continue;
		if (s >= scaled.length) return Number.POSITIVE_INFINITY;
		bits += counts[s]! * (log - Math.log2(Math.abs(scaled[s]!)));
	}
	return bits;
}

const lengthCode = codesOf(literalLengths, 64, 0);
const matchCode = codesOf(matchLengths, 128, 3);

/** The codes of small values. */
function codesOf(kind: CodeKind, size: number, first: number): Uint8Array {
	const codes = new Uint8Array(size);
	let code = 0;
	for (let i = 0; i < size; i++) {
		while (code + 1 < kind.bases.length && kind.bases[code + 1]! <= i + first) code++;
		codes[i] = code;
	}
	return codes;
}

/** The largest number of sequences of a block, as each has a match of at least 4 bytes. */
const MAX_SEQUENCES = ZSTD_BLOCK_MAX / MIN_MATCH + 1;

/** What the search for matches found in a block. */
class Sequences {
	readonly literals = new Uint8Array(ZSTD_BLOCK_MAX);
	literalCount = 0;
	/** Literals, length of the match and offset (as the format codes it) of each sequence. */
	readonly lengths = new Int32Array(MAX_SEQUENCES);
	readonly matches = new Int32Array(MAX_SEQUENCES);
	readonly offsets = new Int32Array(MAX_SEQUENCES);
	count = 0;
	offset1 = 1;
	offset2 = 4;
	offset3 = 8;

	addLiterals(source: Uint8Array, start: number, end: number): void {
		if (end - start < 24) {
			const { literals } = this;
			let o = this.literalCount;
			for (let i = start; i < end; i++) literals[o++] = source[i]!;
			this.literalCount = o;
			return;
		}
		this.literals.set(source.subarray(start, end), this.literalCount);
		this.literalCount += end - start;
	}

	add(literals: number, match: number, offset: number): void {
		const { count, offset1, offset2, offset3 } = this;
		let code = offset + 3;
		if (literals > 0) {
			if (offset === offset1) code = 1;
			else if (offset === offset2) code = 2;
			else if (offset === offset3) code = 3;
		} else if (offset === offset2) code = 1;
		else if (offset === offset3) code = 2;
		else if (offset === offset1 - 1) code = 3;
		if (offset !== offset1) {
			if (offset !== offset2) this.offset3 = offset2;
			this.offset2 = offset1;
			this.offset1 = offset;
		}
		this.lengths[count] = literals;
		this.matches[count] = match;
		this.offsets[count] = code;
		this.count = count + 1;
	}
}

/** Gives the end of the bytes from `p` that are the same as those from `m`. */
function matchEnd(view: DataView, p: number, m: number, limit: number): number {
	while (p + 4 <= limit) {
		const different = view.getInt32(p, true) ^ view.getInt32(m, true);
		if (different !== 0) return p + ((31 - Math.clz32(different & -different)) >>> 3);
		p += 4;
		m += 4;
	}
	while (p < limit && view.getUint8(p) === view.getUint8(m)) {
		p++;
		m++;
	}
	return p;
}

/** Finds matches in the blocks of a text that lies in one array. */
class MatchFinder {
	readonly #hashBits: number;
	readonly #heads: Int32Array;
	/** For levels from 4: the place before with the same hash, for the last bytes of the window. */
	readonly #before: Int32Array | undefined;
	readonly #attempts: number;
	readonly #mask: number;
	readonly window: number;
	#next = 0;

	constructor(level: number, size: number) {
		const windowLog = Math.max(Math.min(level < 3 ? 19 : level < 6 ? 21 : 22, highBit(Math.max(size, 2) - 1) + 1), 10);
		this.window = 1 << windowLog;
		this.#hashBits = Math.min(level < 2 ? 15 : 17, windowLog + 1);
		this.#heads = new Int32Array(1 << this.#hashBits).fill(-1);
		this.#attempts = level < 4 ? 0 : 1 << Math.min(level - 2, 9);
		this.#mask = this.window - 1;
		this.#before = this.#attempts > 0 ? new Int32Array(this.window) : undefined;
	}

	/** Says that all places moved by `distance` to the front. */
	move(distance: number): void {
		const heads = this.#heads;
		for (let i = 0; i < heads.length; i++) heads[i] = Math.max(heads[i]! - distance, -1);
		const before = this.#before;
		if (before) for (let i = 0; i < before.length; i++) before[i] = Math.max(before[i]! - distance, -1);
		this.#next -= distance;
	}

	find(source: Uint8Array, view: DataView, start: number, end: number, found: Sequences): void {
		if (this.#before) this.#findBest(source, view, start, end, found);
		else this.#findFast(source, view, start, end, found);
	}

	#findFast(source: Uint8Array, view: DataView, start: number, end: number, found: Sequences): void {
		const heads = this.#heads;
		const shift = 32 - this.#hashBits;
		const { window } = this;
		const last = end - 8;
		let anchor = start;
		let p = start;
		let tries = 1 << 7;
		while (p <= last) {
			const word = view.getInt32(p, true);
			// Five bytes go into the hash, since short matches far away do not pay.
			const slot = (Math.imul(word, 0x9e3779b1) ^ Math.imul(source[p + 4]!, 0x85ebca77)) >>> shift;
			let m = heads[slot]!;
			heads[slot] = p;
			let at = p;
			const repeated = p + 1 - found.offset1;
			if (repeated >= 0 && p < last && view.getInt32(p + 1, true) === view.getInt32(repeated, true)) {
				at = p + 1;
				m = repeated;
			} else if (m < 0 || p - m > window || view.getInt32(m, true) !== word) {
				p += tries++ >>> 7;
				continue;
			} else {
				while (at > anchor && m > 0 && source[at - 1] === source[m - 1]) {
					at--;
					m--;
				}
			}
			const stop = matchEnd(view, at + MIN_MATCH, m + MIN_MATCH, end);
			found.addLiterals(source, anchor, at);
			found.add(at - anchor, stop - at, at - m);
			if (stop <= last) {
				const q = stop - 2;
				heads[(Math.imul(view.getInt32(q, true), 0x9e3779b1) ^ Math.imul(source[q + 4]!, 0x85ebca77)) >>> shift] = q;
			}
			p = stop;
			anchor = stop;
			tries = 1 << 7;
		}
		found.addLiterals(source, anchor, end);
	}

	#findBest(source: Uint8Array, view: DataView, start: number, end: number, found: Sequences): void {
		const heads = this.#heads;
		const before = this.#before!;
		const mask = this.#mask;
		const shift = 32 - this.#hashBits;
		const { window } = this;
		const last = end - 8;
		let place = 0;
		/** The best match at `p`, if it saves more than `least`; the length is given and the place is left in `place`. */
		const search = (p: number, least: number): number => {
			for (; this.#next <= p; this.#next++) {
				const slot = Math.imul(view.getInt32(this.#next, true), 0x9e3779b1) >>> shift;
				before[this.#next & mask] = heads[slot]!;
				heads[slot] = this.#next;
			}
			const word = view.getInt32(p, true);
			let best = 0;
			let gain = least;
			const repeated = p - found.offset1;
			if (repeated >= 0 && view.getInt32(repeated, true) === word) {
				best = matchEnd(view, p + MIN_MATCH, repeated + MIN_MATCH, end) - p;
				if (best * 4 > gain) {
					gain = best * 4;
					place = repeated;
				} else best = 0;
			}
			let m = before[p & mask]!;
			for (let left = this.#attempts; left > 0 && m >= 0 && p - m < window; left--) {
				if (view.getInt32(m, true) === word) {
					const length = matchEnd(view, p + MIN_MATCH, m + MIN_MATCH, end) - p;
					const value = length * 4 - highBit(p - m + 1);
					if (value > gain) {
						gain = value;
						best = length;
						place = m;
						if (p + length === end) break;
					}
				}
				const older = before[m & mask]!;
				if (older >= m) break;
				m = older;
			}
			value = gain;
			return best;
		};
		let value = 0;
		let anchor = start;
		let p = start;
		while (p <= last) {
			let length = search(p, 0);
			if (length < MIN_MATCH) {
				p += 1 + ((p - anchor) >> 8);
				continue;
			}
			let m = place;
			while (p + 1 <= last) {
				const longer = search(p + 1, value + 4);
				if (longer === 0) break;
				p++;
				length = longer;
				m = place;
			}
			while (p > anchor && m > 0 && source[p - 1] === source[m - 1]) {
				p--;
				m--;
				length++;
			}
			found.addLiterals(source, anchor, p);
			found.add(p - anchor, length, p - m);
			p += length;
			anchor = p;
		}
		found.addLiterals(source, anchor, end);
	}
}

const codeCounts = new Uint32Array(256);
const lengthCodes = new Uint8Array(MAX_SEQUENCES);
const matchCodes = new Uint8Array(MAX_SEQUENCES);
const offsetCodes = new Uint8Array(MAX_SEQUENCES);

/** Chooses how to describe the table for one kind of code, writes that, and gives the table and the mode. */
function writeTable(writer: BitWriter, codes: Uint8Array, count: number, kind: CodeKind): { table: StateTable; mode: number } {
	codeCounts.fill(0);
	let symbols = 0;
	for (let i = 0; i < count; i++) {
		const code = codes[i]!;
		codeCounts[code]!++;
		if (code >= symbols) symbols = code + 1;
	}
	const defaultCost = cost(codeCounts, symbols, kind.defaults, kind.defaultLog);
	if (codeCounts[symbols - 1] === count && count > 2) {
		writer.out[writer.at++] = symbols - 1;
		return {
			table: new StateTable(
				Int16Array.from({ length: symbols }, (_, s) => (s === symbols - 1 ? 1 : 0)),
				symbols,
				0,
			),
			mode: 1,
		};
	}
	const log = tableLog(symbols, count, kind.maxLog);
	const scaled = normalize(codeCounts, symbols, count, log);
	const start = writer.at;
	if (count > 8) {
		writeCounts(writer, scaled, symbols, log);
		if ((writer.at - start) * 8 + cost(codeCounts, symbols, scaled, log) < defaultCost) {
			return { table: new StateTable(scaled, symbols, log), mode: 2 };
		}
		writer.at = start;
	}
	if (defaultCost < Number.POSITIVE_INFINITY) {
		let table = defaultTables.get(kind);
		if (!table) {
			table = new StateTable(kind.defaults, kind.defaults.length, kind.defaultLog);
			defaultTables.set(kind, table);
		}
		return { table, mode: 0 };
	}
	writeCounts(writer, scaled, symbols, log);
	return { table: new StateTable(scaled, symbols, log), mode: 2 };
}

function writeSequences(writer: BitWriter, found: Sequences): void {
	const { count, lengths, matches } = found;
	const { out } = writer;
	if (count < 128) out[writer.at++] = count;
	else if (count < 0x7f00) {
		out[writer.at++] = (count >> 8) + 128;
		out[writer.at++] = count;
	} else {
		out[writer.at++] = 255;
		out[writer.at++] = count - 0x7f00;
		out[writer.at++] = (count - 0x7f00) >> 8;
	}
	if (count === 0) return;
	for (let i = 0; i < count; i++) {
		const length = lengths[i]!;
		const match = matches[i]! - 3;
		lengthCodes[i] = length < 64 ? lengthCode[length]! : highBit(length) + 19;
		matchCodes[i] = match < 128 ? matchCode[match]! : highBit(match) + 36;
		offsetCodes[i] = highBit(found.offsets[i]!);
	}
	const modes = writer.at++;
	const length = writeTable(writer, lengthCodes, count, literalLengths);
	const offset = writeTable(writer, offsetCodes, count, offsets);
	const match = writeTable(writer, matchCodes, count, matchLengths);
	out[modes] = (length.mode << 6) | (offset.mode << 4) | (match.mode << 2);

	let i = count - 1;
	let matchState = match.table.start(matchCodes[i]!);
	let offsetState = offset.table.start(offsetCodes[i]!);
	let lengthState = length.table.start(lengthCodes[i]!);
	for (;;) {
		writer.add(lengths[i]! - literalLengths.bases[lengthCodes[i]!]!, literalLengths.bits[lengthCodes[i]!]!);
		writer.add(matches[i]! - matchLengths.bases[matchCodes[i]!]!, matchLengths.bits[matchCodes[i]!]!);
		writer.addLong(found.offsets[i]!, offsetCodes[i]!);
		if (--i < 0) break;
		offsetState = offset.table.write(writer, offsetState, offsetCodes[i]!);
		matchState = match.table.write(writer, matchState, matchCodes[i]!);
		lengthState = length.table.write(writer, lengthState, lengthCodes[i]!);
	}
	match.table.end(writer, matchState);
	offset.table.end(writer, offsetState);
	length.table.end(writer, lengthState);
	writer.close();
}

function writeLiteralsHeader(out: Uint8Array, at: number, kind: number, size: number): number {
	if (size < 32) {
		out[at] = kind | (size << 3);
		return at + 1;
	}
	out[at] = kind | (size < 4096 ? 4 : 12) | (size << 4);
	out[at + 1] = size >> 4;
	if (size < 4096) return at + 2;
	out[at + 2] = size >> 12;
	return at + 3;
}

const codes = new Uint16Array(256);

/** Writes the weights of the Huffman codes, and gives false if they cannot be written. */
function writeWeights(writer: BitWriter, lengths: Uint8Array, longest: number): boolean {
	let symbols = 256;
	while (lengths[symbols - 1] === 0) symbols--;
	// The last weight follows from the others.
	const count = symbols - 1;
	const weights = lengths.subarray(0, count).map((length) => (length === 0 ? 0 : longest + 1 - length));
	const start = writer.at++;
	const weightCounts = new Uint32Array(longest + 1);
	for (const weight of weights) weightCounts[weight]!++;
	if (count > 1 && weightCounts.every((n) => n < count)) {
		let used = longest + 1;
		while (weightCounts[used - 1] === 0) used--;
		const log = tableLog(used, count, 6);
		const scaled = normalize(weightCounts, used, count, log);
		writeCounts(writer, scaled, used, log);
		const table = new StateTable(scaled, used, log);
		let i = count - 1;
		// Two states take turns; the one of the first symbol is written last.
		let own = table.start(weights[i--]!);
		let other = table.start(weights[i--]!);
		for (; i >= 0; i--) {
			const next = table.write(writer, own, weights[i]!);
			own = other;
			other = next;
		}
		table.end(writer, own);
		table.end(writer, other);
		writer.close();
		const size = writer.at - start - 1;
		if (size < 128 && (size < (count + 1) >> 1 || count > 128)) {
			writer.out[start] = size;
			return true;
		}
		writer.at = start + 1;
	}
	if (count > 128) return false;
	writer.out[start] = count + 127;
	for (let i = 0; i < count; i += 2) writer.out[writer.at++] = (weights[i]! << 4) | (i + 1 < count ? weights[i + 1]! : 0);
	return true;
}

/** Writes the literals with codes of their own, or gives false if that does not make them smaller. */
function writeHuffman(writer: BitWriter, found: Sequences): boolean {
	const { literals, literalCount: size } = found;
	const { out } = writer;
	const start = writer.at;
	if (size < 48) return false;
	const counts = new Uint32Array(256);
	for (let i = 0; i < size; i++) counts[literals[i]!]!++;
	if (counts[literals[0]!] === size) {
		writer.at = writeLiteralsHeader(out, start, 1, size);
		out[writer.at++] = literals[0]!;
		return true;
	}
	const lengths = huffmanLengths(counts, 256, Math.max(Math.min(11, highBit(size - 1) - 1), 8));
	let longest = 0;
	let bits = 0;
	for (let s = 0; s < 256; s++) {
		if (lengths[s]! > longest) longest = lengths[s]!;
		bits += counts[s]! * lengths[s]!;
	}
	if (bits / 8 > size - (size >> 6) - 32) return false;
	let at = 0;
	for (let length = longest; length > 0; length--) {
		for (let s = 0; s < 256; s++) {
			if (lengths[s] !== length) continue;
			codes[s] = at >> (longest - length);
			at += 1 << (longest - length);
		}
	}
	const streams = size < 256 ? 1 : 4;
	const headSize = size < 1024 ? 3 : size < 16384 ? 4 : 5;
	writer.at = start + headSize;
	if (!writeWeights(writer, lengths, longest)) return false;
	const writeStream = (from: number, to: number): void => {
		for (let i = to - 1; i >= from; i--) writer.add(codes[literals[i]!]!, lengths[literals[i]!]!);
		writer.close();
	};
	if (streams === 1) writeStream(0, size);
	else {
		const jump = writer.at;
		writer.at += 6;
		const part = (size + 3) >> 2;
		for (let i = 0; i < 4; i++) {
			const from = writer.at;
			writeStream(i * part, Math.min((i + 1) * part, size));
			if (i < 3) {
				out[jump + 2 * i] = writer.at - from;
				out[jump + 2 * i + 1] = (writer.at - from) >> 8;
			}
		}
	}
	const packed = writer.at - start - headSize;
	if (packed + headSize >= size) return false;
	const format = streams === 1 ? 0 : headSize - 2;
	const sizeBits = headSize === 3 ? 10 : headSize === 4 ? 14 : 18;
	const head = 2 + format * 4 + size * 16 + packed * 2 ** (4 + sizeBits);
	for (let i = 0; i < headSize; i++) out[start + i] = Math.floor(head / 2 ** (8 * i));
	return true;
}

function writeLiterals(writer: BitWriter, found: Sequences): void {
	const start = writer.at;
	if (writeHuffman(writer, found)) return;
	const { literals, literalCount: size } = found;
	writer.at = writeLiteralsHeader(writer.out, start, 0, size);
	writer.out.set(literals.subarray(0, size), writer.at);
	writer.at += size;
}

/** Room for a compressed block, which can get larger than the block before it turns out that compression does not pay. */
const blockOut = new Uint8Array(ZSTD_BLOCK_MAX * 2 + 1024);

/** Compresses the blocks of one frame. */
class BlockCompressor {
	readonly #finder: MatchFinder;
	readonly #found = new Sequences();
	readonly window: number;

	constructor(level: number, size: number) {
		this.#finder = new MatchFinder(level, size);
		this.window = this.#finder.window;
	}

	move(distance: number): void {
		this.#finder.move(distance);
	}

	/** Compresses `source[start, end)`, at most 128 KB, to `out` from `at`, and gives the end of the output. */
	compress(source: Uint8Array, view: DataView, start: number, end: number, last: boolean, out: Uint8Array, at: number): number {
		const size = end - start;
		const found = this.#found;
		const { offset1, offset2, offset3 } = found;
		found.count = 0;
		found.literalCount = 0;
		let packed = 0;
		let kind = 0;
		let equal = start + 1;
		while (equal < end && source[equal] === source[start]) equal++;
		if (size > 4 && equal === end) kind = 1;
		else if (size > 16) {
			this.#finder.find(source, view, start, end, found);
			const writer = new BitWriter(blockOut);
			writeLiterals(writer, found);
			writeSequences(writer, found);
			packed = writer.at;
			if (packed < size - (size >> 7) - 2) kind = 2;
		}
		if (kind !== 2) {
			// The decompressor does not see the offsets of a block that is stored in another way.
			found.offset1 = offset1;
			found.offset2 = offset2;
			found.offset3 = offset3;
		}
		const head = ((kind === 2 ? packed : size) << 3) | (kind << 1) | (last ? 1 : 0);
		out[at] = head;
		out[at + 1] = head >> 8;
		out[at + 2] = head >> 16;
		at += 3;
		if (kind === 2) {
			out.set(blockOut.subarray(0, packed), at);
			return at + packed;
		}
		if (kind === 1) {
			out[at] = source[start]!;
			return at + 1;
		}
		out.set(source.subarray(start, end), at);
		return at + size;
	}
}

/** The most bytes that {@link zstdCompressInto} can write for so many bytes. */
export function zstdBound(size: number): number {
	return size + (Math.floor(size / ZSTD_BLOCK_MAX) + 1) * 3 + 18;
}

/** Compresses `source[start, end)` to one frame in `out` from `at`, and gives the end of the output. */
export function zstdCompressInto(source: Uint8Array, start: number, end: number, out: Uint8Array, at: number, level = 1): number {
	const size = end - start;
	const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
	view.setInt32(at, ZSTD_MAGIC, true);
	// The size of the content is known, so it also says how much memory is needed.
	const format = size < 256 ? 0 : size < 65536 + 256 ? 1 : 2;
	view.setUint8(at + 4, (format << 6) | 32);
	at += 5;
	if (format === 0) view.setUint8(at, size);
	else if (format === 1) view.setUint16(at, size - 256, true);
	else view.setUint32(at, size, true);
	at += [1, 2, 4][format]!;
	const compressor = new BlockCompressor(level, size);
	const text = source.subarray(start, end);
	const from = new DataView(text.buffer, text.byteOffset, text.byteLength);
	let p = 0;
	do {
		const stop = Math.min(p + ZSTD_BLOCK_MAX, size);
		at = compressor.compress(text, from, p, stop, stop === size, out, at);
		p = stop;
	} while (p < size);
	return at;
}

/** Compresses bytes that come in parts to one frame with a checksum. */
export class ZstdCompressor implements ByteTransform {
	readonly #blocks: BlockCompressor;
	readonly #bytes: Uint8Array;
	readonly #view: DataView;
	readonly #hash = new XxHash64();
	#start = 0;
	#end = 0;
	#started = false;

	constructor(level = 1) {
		this.#blocks = new BlockCompressor(level, 1 << 30);
		this.#bytes = new Uint8Array(this.#blocks.window * 2 + ZSTD_BLOCK_MAX);
		this.#view = new DataView(this.#bytes.buffer);
	}

	push(chunk: Uint8Array): Uint8Array {
		return this.#write(chunk, false);
	}

	finish(): Uint8Array {
		return this.#write(new Uint8Array(0), true);
	}

	#write(chunk: Uint8Array, last: boolean): Uint8Array {
		const out = new Uint8Array(zstdBound(this.#end - this.#start + chunk.length) + 8);
		let o = 0;
		if (!this.#started) {
			this.#started = true;
			// The window takes the whole power of two of its byte, and the frame ends with a checksum.
			out.set([0x28, 0xb5, 0x2f, 0xfd, 4, (highBit(this.#blocks.window) - 10) << 3]);
			o = 6;
		}
		this.#hash.update(chunk);
		for (let taken = 0; taken < chunk.length || last; ) {
			if (this.#end === this.#bytes.length) {
				const distance = this.#start - this.#blocks.window;
				this.#bytes.copyWithin(0, distance, this.#end);
				this.#blocks.move(distance);
				this.#start -= distance;
				this.#end -= distance;
			}
			const size = Math.min(chunk.length - taken, this.#start + ZSTD_BLOCK_MAX - this.#end, this.#bytes.length - this.#end);
			this.#bytes.set(chunk.subarray(taken, taken + size), this.#end);
			taken += size;
			this.#end += size;
			const atEnd = last && taken === chunk.length;
			if (this.#end - this.#start < ZSTD_BLOCK_MAX && !atEnd) continue;
			o = this.#blocks.compress(this.#bytes, this.#view, this.#start, this.#end, atEnd, out, o);
			this.#start = this.#end;
			if (atEnd) break;
		}
		if (last) {
			const words = new Int32Array(2);
			this.#hash.finish(words, 0);
			new DataView(out.buffer).setInt32(o, words[0]!, true);
			o += 4;
		}
		return out.subarray(0, o);
	}
}
