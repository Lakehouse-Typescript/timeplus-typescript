/** Snappy: single blocks, the frames of its own format, and the blocks that Hadoop writes. */
import { DbError } from "../errors.ts";
import { crc32c } from "../hash/crc.ts";
import { type ByteTransform, joinBytes, NO_BYTES, PendingInput } from "./transform.ts";

type Failure = "INVALID_INPUT" | "BUFFER_TOO_SMALL" | "NEEDS_MORE_INPUT";

function failed(reason: Failure = "INVALID_INPUT", format = "snappy"): never {
	throw new DbError("SNAPPY_UNCOMPRESS_FAILED", `${format} decode error: ${reason}`);
}

/** Decompresses a block. */
export function snappyDecompress(source: Uint8Array): Uint8Array {
	const text = decode(source, Number.POSITIVE_INFINITY);
	return typeof text === "string" ? failed(text) : text;
}

/** Decompresses a block with a text of up to `limit` bytes, or says what is wrong. */
function decode(source: Uint8Array, limit: number): Uint8Array | Failure {
	const end = source.length;
	let size = 0;
	let p = 0;
	for (let byte = 128; byte >= 128; p++) {
		if (p >= end || p >= 5) return "INVALID_INPUT";
		byte = source[p]!;
		size += (byte & 127) * 2 ** (7 * p);
	}
	if (size > limit) return "BUFFER_TOO_SMALL";
	// No element makes more than 64 bytes out of three.
	if (size > (end - p) * 64) return "INVALID_INPUT";
	const out = new Uint8Array(size);
	let o = 0;
	while (p < end) {
		const tag = source[p++]!;
		const kind = tag & 3;
		if (kind === 0) {
			let length = (tag >> 2) + 1;
			if (length > 60) {
				const bytes = length - 60;
				if (p + bytes > end) return "INVALID_INPUT";
				length = 1;
				for (let i = 0; i < bytes; i++) length += source[p++]! * 2 ** (8 * i);
			}
			if (p + length > end || o + length > size) return "INVALID_INPUT";
			if (length <= 16) for (let i = 0; i < length; i++) out[o + i] = source[p + i]!;
			else out.set(source.subarray(p, p + length), o);
			p += length;
			o += length;
			continue;
		}
		const bytes = kind === 3 ? 4 : kind;
		if (p + bytes > end) return "INVALID_INPUT";
		const length = kind === 1 ? ((tag >> 2) & 7) + 4 : (tag >> 2) + 1;
		let distance = source[p]!;
		if (kind === 1) distance += (tag >> 5) << 8;
		else {
			distance += source[p + 1]! << 8;
			if (kind === 3) distance += source[p + 2]! * 2 ** 16 + source[p + 3]! * 2 ** 24;
		}
		p += bytes;
		if (distance === 0 || distance > o || o + length > size) return "INVALID_INPUT";
		for (const stop = o + length; o < stop; o++) out[o] = out[o - distance]!;
	}
	if (o !== size) return "INVALID_INPUT";
	return out;
}

/** Matches only look back within pieces of this size. */
const PIECE = 1 << 16;
const TABLE_BITS = 14;
/** Behind the last place where a match may start there are as many bytes. */
const MARGIN = 15;

/** The most bytes that a block can have for so many bytes of text. */
export const snappyBound = (size: number): number => 32 + size + Math.ceil(size / 6);

/** Compresses to a block. */
export function snappyCompress(source: Uint8Array): Uint8Array {
	const out = new Uint8Array(snappyBound(source.length));
	const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
	const table = new Uint16Array(1 << TABLE_BITS);
	let o = 0;
	let size = source.length;
	for (; size >= 128; size = Math.floor(size / 128)) out[o++] = (size % 128) + 128;
	out[o++] = size;

	const writeLiterals = (from: number, to: number): void => {
		const last = to - from - 1;
		if (last < 0) return;
		if (last < 60) out[o++] = last << 2;
		else {
			const bytes = last < 1 << 8 ? 1 : 2;
			out[o++] = (59 + bytes) << 2;
			for (let i = 0; i < bytes; i++) out[o++] = last >> (8 * i);
		}
		out.set(source.subarray(from, to), o);
		o += to - from;
	};
	const writeMatch = (distance: number, length: number): void => {
		while (length > 0) {
			// No part may be shorter than four bytes.
			const part = length > 67 ? 64 : length > 64 ? 60 : length;
			if (part < 12 && distance < 2048) {
				out[o++] = 1 | ((part - 4) << 2) | ((distance >> 8) << 5);
				out[o++] = distance;
			} else {
				out[o++] = 2 | ((part - 1) << 2);
				out[o++] = distance;
				out[o++] = distance >> 8;
			}
			length -= part;
		}
	};

	for (let start = 0; start < source.length; start += PIECE) {
		const end = Math.min(start + PIECE, source.length);
		const limit = end - MARGIN;
		table.fill(0);
		let anchor = start;
		let misses = 32;
		for (let p = start + 1; p < limit; ) {
			const word = view.getInt32(p, true);
			const slot = Math.imul(word, 0x1e35a7bd) >>> (32 - TABLE_BITS);
			const match = start + table[slot]!;
			table[slot] = p - start;
			if (view.getInt32(match, true) !== word) {
				// Bytes without matches are skipped faster and faster.
				p += misses++ >> 5;
				continue;
			}
			let length = 4;
			while (p + length < end && source[p + length] === source[match + length]) length++;
			writeLiterals(anchor, p);
			writeMatch(p - match, length);
			p += length;
			anchor = p;
			misses = 32;
		}
		writeLiterals(anchor, end);
	}
	return out.slice(0, o);
}

/** The largest text of a block from Hadoop, which is the size of a buffer in Proton. */
const HADOOP_LIMIT = 1 << 20;
const HADOOP = "hadoop snappy";

/** Reads what Hadoop writes: the size of a text, and then for each piece of it the size of a block and the block. All sizes have four bytes. */
export class HadoopSnappyDecompressor implements ByteTransform {
	readonly #input = new PendingInput();
	/** What is missing of the current text. */
	#left = 0;
	#isInside = false;

	push(chunk: Uint8Array): Uint8Array {
		const input = this.#input;
		input.append(chunk);
		const output: Uint8Array[] = [];
		while (input.size >= 4) {
			const view = new DataView(input.bytes.buffer, input.bytes.byteOffset + input.start, input.size);
			const size = view.getInt32(0);
			if (!this.#isInside) {
				if (size < 0) failed("INVALID_INPUT", HADOOP);
				this.#left = size;
				this.#isInside = size > 0;
				input.start += 4;
				continue;
			}
			if (size <= 0) failed("INVALID_INPUT", HADOOP);
			if (input.size < 4 + size) break;
			const text = decode(input.bytes.subarray(input.start + 4, input.start + 4 + size), HADOOP_LIMIT);
			if (typeof text === "string") return failed(text, HADOOP);
			if (text.length > this.#left) failed("INVALID_INPUT", HADOOP);
			input.start += 4 + size;
			this.#left -= text.length;
			this.#isInside = this.#left > 0;
			output.push(text);
		}
		return output.length === 0 ? NO_BYTES : joinBytes(output);
	}

	finish(): Uint8Array {
		if (this.#isInside || this.#input.size > 0) failed("NEEDS_MORE_INPUT", HADOOP);
		return NO_BYTES;
	}
}

/** The kinds of chunks in the format of snappy itself. */
const CHUNK_COMPRESSED = 0;
const CHUNK_STORED = 1;
const FIRST_SKIPPED = 0x80;
const CHUNK_START = 0xff;
const START = Uint8Array.of(CHUNK_START, 6, 0, 0, ...Array.from("sNaPpY", (char) => char.charCodeAt(0)));

/** Sums are changed, since the sum of a text that has its own sum inside is a poor one. */
function maskedSum(bytes: Uint8Array): number {
	const sum = crc32c(bytes);
	return (((sum >>> 15) | (sum << 17)) + 0xa282ead8) >>> 0;
}

export class SnappyFrameDecompressor implements ByteTransform {
	readonly #input = new PendingInput();
	#hasStarted = false;

	push(chunk: Uint8Array): Uint8Array {
		const input = this.#input;
		input.append(chunk);
		const output: Uint8Array[] = [];
		while (input.size >= 4) {
			const view = new DataView(input.bytes.buffer, input.bytes.byteOffset + input.start, input.size);
			const word = view.getUint32(0, true);
			const kind = word & 255;
			const size = word >>> 8;
			if (!this.#hasStarted && kind !== CHUNK_START) failed();
			if (view.byteLength < 4 + size) break;
			const body = input.bytes.subarray(input.start + 4, input.start + 4 + size);
			input.start += 4 + size;
			if (kind === CHUNK_START) {
				if (size !== 6 || body.some((byte, i) => byte !== START[4 + i])) failed();
				this.#hasStarted = true;
			} else if (kind === CHUNK_COMPRESSED || kind === CHUNK_STORED) {
				if (size < 4) failed();
				const text = kind === CHUNK_STORED ? body.slice(4) : snappyDecompress(body.subarray(4));
				if (text.length > PIECE || maskedSum(text) !== view.getUint32(4, true)) failed();
				output.push(text);
			} else if (kind < FIRST_SKIPPED) failed();
		}
		return output.length === 0 ? NO_BYTES : joinBytes(output);
	}

	finish(): Uint8Array {
		if (this.#input.size > 0) failed("NEEDS_MORE_INPUT");
		return NO_BYTES;
	}
}

/** Compresses to the format of snappy itself, a chunk for each 64 KB. */
export class SnappyFrameCompressor implements ByteTransform {
	readonly #piece = new Uint8Array(PIECE);
	#size = 0;
	#start: Uint8Array[] = [START];

	push(chunk: Uint8Array): Uint8Array {
		const output = this.#start;
		this.#start = [];
		for (let taken = 0; taken < chunk.length; ) {
			const size = Math.min(PIECE - this.#size, chunk.length - taken);
			this.#piece.set(chunk.subarray(taken, taken + size), this.#size);
			this.#size += size;
			taken += size;
			if (this.#size === PIECE) output.push(this.#chunk());
		}
		return output.length === 0 ? NO_BYTES : joinBytes(output);
	}

	finish(): Uint8Array {
		return joinBytes([...this.#start, ...(this.#size > 0 ? [this.#chunk()] : [])]);
	}

	#chunk(): Uint8Array {
		const text = this.#piece.subarray(0, this.#size);
		this.#size = 0;
		const packed = snappyCompress(text);
		const isStored = packed.length >= text.length;
		const body = isStored ? text : packed;
		const chunk = new Uint8Array(8 + body.length);
		const view = new DataView(chunk.buffer);
		view.setUint32(0, ((body.length + 4) << 8) | (isStored ? CHUNK_STORED : CHUNK_COMPRESSED), true);
		view.setUint32(4, maskedSum(text), true);
		chunk.set(body, 8);
		return chunk;
	}
}
