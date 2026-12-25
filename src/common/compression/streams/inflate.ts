/** Decompression of deflate: raw, with the frame of zlib or with the one of gzip. */
import { DbError } from "../../errors.ts";
import { adler32 } from "../../hash/adler.ts";
import { crc32 } from "../../hash/crc.ts";
import { type ByteTransform, OutputWindow } from "../transform.ts";
import { BitInput } from "./bit-input.ts";
import {
	codeLengthOrder,
	distanceBases,
	distanceBits,
	END_OF_BLOCK,
	fixedDistanceLengths,
	fixedLiteralLengths,
	lengthBases,
	lengthBits,
	MAX_MATCH,
	WINDOW_SIZE,
} from "./deflate-tables.ts";
import { PrefixCode } from "./prefix-code.ts";

export type DeflateFrame = "raw" | "zlib" | "gzip";

/** Copies of matches may write some bytes too many. */
const MARGIN = MAX_MATCH + 8;
const OUTPUT_STEP = 1 << 16;

const GZIP_HEADER_CRC = 2;
const GZIP_EXTRA = 4;
const GZIP_NAME = 8;
const GZIP_COMMENT = 16;

function failed(reason: "data error" | "buffer error" | "need dictionary"): never {
	throw new DbError("ZLIB_INFLATE_FAILED", `inflate failed: ${reason}`);
}

export class Inflater implements ByteTransform {
	readonly #frame: DeflateFrame;
	readonly #input = new BitInput();
	readonly #window = new OutputWindow();
	readonly #literals = new PrefixCode(288);
	readonly #distances = new PrefixCode(32);
	readonly #lengths = new Uint8Array(288 + 32);
	/** What comes next in the input. */
	#state: "header" | "block" | "stored" | "coded" | "trailer" = "header";
	#lastBlock = false;
	/** Bytes that are left in a stored block. */
	#stored = 0;
	#checksum = 0;
	#size = 0;
	/** Up to here the output is in the checksum. */
	#checked = 0;
	#streams = 0;

	constructor(frame: DeflateFrame) {
		this.#frame = frame;
	}

	push(chunk: Uint8Array): Uint8Array {
		this.#input.append(chunk);
		while (this.#step()) {}
		this.#check();
		return this.#window.take();
	}

	finish(): Uint8Array {
		const rest = this.#isOver ? 0 : this.#input.end - this.#input.bit;
		if (this.#state !== "header" || this.#streams === 0 || rest >= 8) failed("buffer error");
		return this.#window.take();
	}

	/** Without a frame there is one stream, and what comes after it does not count: Avro files of Python have a part of a checksum there. */
	get #isOver(): boolean {
		return this.#frame === "raw" && this.#streams > 0;
	}

	/** Does the next part, or gives false if it is not there yet. */
	#step(): boolean {
		const input = this.#input;
		const before = input.bit;
		let isDone: boolean;
		switch (this.#state) {
			case "header":
				isDone = !input.isEmpty && !this.#isOver && this.#header();
				break;
			case "block":
				isDone = this.#blockHeader();
				break;
			case "stored":
				return this.#copyStored();
			case "coded":
				return this.#decode();
			case "trailer":
				isDone = this.#trailer();
		}
		if (!isDone) input.bit = before;
		return isDone;
	}

	#startStream(): void {
		this.#state = "block";
		this.#lastBlock = false;
		this.#checksum = this.#frame === "zlib" ? 1 : 0;
		this.#size = 0;
		this.#checked = this.#window.end;
		this.#window.floor = this.#window.end;
	}

	#header(): boolean {
		const isThere = this.#frame === "raw" || (this.#frame === "gzip" ? this.#gzipHeader() : this.#zlibHeader());
		if (isThere) this.#startStream();
		return isThere;
	}

	#zlibHeader(): boolean {
		const input = this.#input;
		const method = input.read(8);
		const flags = input.read(8);
		if (input.isShort) return false;
		if ((method * 256 + flags) % 31 !== 0 || (method & 15) !== 8 || method >> 4 > 7) failed("data error");
		if (flags & 32) failed("need dictionary");
		return true;
	}

	#gzipHeader(): boolean {
		const input = this.#input;
		const start = input.bit >>> 3;
		const magic = input.read(16);
		if (input.isShort) return false;
		if (magic !== 0x8b1f) failed("data error");
		const method = input.read(8);
		const flags = input.read(8);
		if (input.isShort) return false;
		if (method !== 8 || flags >= 32) failed("data error");
		input.bit += 6 * 8;
		if (flags & GZIP_EXTRA) input.bit += 8 * input.read(16);
		for (const text of [GZIP_NAME, GZIP_COMMENT]) {
			if (flags & text) while (!input.isShort && input.read(8) !== 0) {}
		}
		if (flags & GZIP_HEADER_CRC && !input.isShort) {
			const sum = crc32(input.bytes, start, input.bit >>> 3) & 0xffff;
			if (input.read(16) !== sum && !input.isShort) failed("data error");
		}
		return !input.isShort;
	}

	#blockHeader(): boolean {
		const input = this.#input;
		const isLast = input.read(1) === 1;
		const kind = input.read(2);
		if (input.isShort) return false;
		if (kind === 0) {
			input.skipToByte();
			const size = input.read(16);
			const inverted = input.read(16);
			if (input.isShort) return false;
			if ((size ^ inverted) !== 0xffff) failed("data error");
			this.#stored = size;
			this.#state = "stored";
		} else if (kind === 1) {
			this.#literals.build(fixedLiteralLengths);
			this.#distances.build(fixedDistanceLengths);
			this.#state = "coded";
		} else if (kind === 2) {
			if (!this.#readCodes()) return false;
			this.#state = "coded";
		} else failed("data error");
		this.#lastBlock = isLast;
		return true;
	}

	/** Reads the codes of a block. */
	#readCodes(): boolean {
		const input = this.#input;
		const literals = input.read(5) + 257;
		const distances = input.read(5) + 1;
		const codes = input.read(4) + 4;
		if (input.isShort) return false;
		if (literals > 286 || distances > 30) failed("data error");
		const lengths = this.#lengths.fill(0);
		for (let i = 0; i < codes; i++) lengths[codeLengthOrder[i]!] = input.read(3);
		if (input.isShort) return false;
		// The table of literals is free until they are known, so it can hold these codes.
		const code = this.#literals;
		if (code.build(lengths, 0, 19) !== 0) failed("data error");
		lengths.fill(0);
		const all = literals + distances;
		for (let i = 0; i < all; ) {
			const entry = code.find(input.peek());
			input.bit += entry & 15;
			const symbol = entry >>> 4;
			if (symbol < 16) {
				lengths[i++] = symbol;
				continue;
			}
			const count = symbol === 16 ? input.read(2) + 3 : symbol === 17 ? input.read(3) + 3 : input.read(7) + 11;
			if (input.isShort) return false;
			if (i + count > all || (symbol === 16 && i === 0)) failed("data error");
			lengths.fill(symbol === 16 ? lengths[i - 1]! : 0, i, i + count);
			i += count;
		}
		if (input.isShort) return false;
		if (lengths[END_OF_BLOCK] === 0) failed("data error");
		for (const [prefixCode, start, end] of [
			[this.#literals, 0, literals],
			[this.#distances, literals, all],
		] as const) {
			const left = prefixCode.build(lengths, start, end);
			// Codes may be missing only if there is none or a single one of one bit.
			if (left < 0 || (left > 0 && lengths.subarray(start, end).some((length) => length > 1))) failed("data error");
		}
		return true;
	}

	#endBlock(): void {
		if (!this.#lastBlock) this.#state = "block";
		else if (this.#frame === "raw") this.#endStream();
		else this.#state = "trailer";
	}

	#endStream(): void {
		this.#input.skipToByte();
		this.#streams++;
		this.#state = "header";
	}

	#copyStored(): boolean {
		const input = this.#input;
		const window = this.#window;
		const at = input.bit >>> 3;
		const size = Math.min(this.#stored, (input.end >>> 3) - at);
		this.#reserve(size);
		window.bytes.set(input.bytes.subarray(at, at + size), window.end);
		window.end += size;
		input.bit += 8 * size;
		this.#stored -= size;
		if (this.#stored > 0) return false;
		this.#endBlock();
		return true;
	}

	/** Makes room in the output. What was moved out of the window is in the checksum before. */
	#reserve(size: number): void {
		const window = this.#window;
		if (window.end + size <= window.bytes.length) return;
		this.#check();
		window.reserve(size, WINDOW_SIZE);
		this.#checked = window.end;
	}

	/** Decodes literals and matches until the block or the input ends. */
	#decode(): boolean {
		const input = this.#input;
		const window = this.#window;
		const literals = this.#literals;
		const distances = this.#distances;
		const { view, end } = input;
		let { bit } = input;
		for (;;) {
			this.#reserve(OUTPUT_STEP + MARGIN);
			const { bytes: out, floor } = window;
			const outView = new DataView(out.buffer);
			const limit = out.length - MARGIN;
			let o = window.end;
			while (o < limit) {
				let bits = view.getInt32(bit >>> 3, true) >>> (bit & 7);
				let entry = literals.find(bits);
				let next = bit + (entry & 15);
				if (next > end) break;
				if (entry < END_OF_BLOCK << 4) {
					if (entry === 0) {
						if (end - bit < 15) break;
						failed("data error");
					}
					out[o++] = entry >>> 4;
					bit = next;
					continue;
				}
				if (entry >>> 4 === END_OF_BLOCK) {
					input.bit = next;
					window.end = o;
					this.#endBlock();
					return true;
				}
				const symbol = (entry >>> 4) - END_OF_BLOCK - 1;
				if (symbol >= 29) failed("data error");
				const moreLength = lengthBits[symbol]!;
				const length = lengthBases[symbol]! + ((bits >>> (entry & 15)) & ((1 << moreLength) - 1));
				next += moreLength;
				bits = view.getInt32(next >>> 3, true) >>> (next & 7);
				entry = distances.find(bits);
				if (entry === 0) {
					if (end - next < 15) break;
					failed("data error");
				}
				next += entry & 15;
				const kind = entry >>> 4;
				if (next <= end && kind >= 30) failed("data error");
				const moreDistance = distanceBits[kind]!;
				bits = view.getInt32(next >>> 3, true) >>> (next & 7);
				const distance = distanceBases[kind]! + (bits & ((1 << moreDistance) - 1));
				next += moreDistance;
				if (next > end) break;
				let from = o - distance;
				if (from < floor || distance > WINDOW_SIZE) failed("data error");
				bit = next;
				const stop = o + length;
				if (distance >= 4) {
					for (; o < stop; o += 4, from += 4) outView.setInt32(o, outView.getInt32(from, true), true);
				} else {
					while (o < stop) out[o++] = out[from++]!;
				}
				o = stop;
			}
			window.end = o;
			input.bit = bit;
			if (o < limit) return false;
		}
	}

	/** Adds the new output to the checksum. */
	#check(): void {
		const { bytes, end } = this.#window;
		const start = this.#checked;
		this.#checked = end;
		if (start === end || this.#frame === "raw") return;
		this.#size = (this.#size + end - start) >>> 0;
		this.#checksum = this.#frame === "gzip" ? crc32(bytes, start, end, this.#checksum) : adler32(bytes, start, end, this.#checksum);
	}

	#trailer(): boolean {
		const input = this.#input;
		input.skipToByte();
		const at = input.bit >>> 3;
		const isGzip = this.#frame === "gzip";
		input.bit += isGzip ? 64 : 32;
		if (input.isShort) return false;
		this.#check();
		if (input.view.getUint32(at, isGzip) !== this.#checksum) failed("data error");
		if (isGzip && input.view.getUint32(at + 4, true) !== this.#size) failed("data error");
		this.#endStream();
		return true;
	}
}
