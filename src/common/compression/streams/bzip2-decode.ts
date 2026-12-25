/** Decompression of bzip2. */
import { DbError } from "../../errors.ts";
import { type ByteTransform, joinBytes, NO_BYTES } from "../transform.ts";
import { BitInput } from "./bit-input.ts";
import { addToStreamCrc, BLOCK_MAGIC, BLOCK_UNIT, END_MAGIC, GROUP_SIZE, MOST_TABLES, RUN_B, updateCrc } from "./bzip2-format.ts";
import { randomDistances } from "./bzip2-random.ts";

const DATA_ERROR = -4;
const MAGIC_ERROR = -5;
const STREAM_END = 4;

function failed(code = DATA_ERROR): never {
	throw new DbError("BZIP2_STREAM_DECODER_FAILED", `bzip2 stream decoder failed: error code: ${code}`);
}

const MOST_BITS = 20;
/** Codes of up to this many bits are found with one look into a table. */
const DIRECT_BITS = 10;
const MOST_SELECTORS = 18002;

/** The codes of one table; the first bit of a code is the highest one. */
class SymbolCodes {
	readonly #symbols: number[] = [];
	/** For each length: the last code, and what to take off from a code for its place in the list of symbols. */
	readonly #lastCodes = new Int32Array(MOST_BITS + 1).fill(-1);
	readonly #offsets = new Int32Array(MOST_BITS + 1);
	/** For the next bits: `symbol << 5 | length`, or 0 if the code is longer. */
	readonly #direct = new Uint16Array(1 << DIRECT_BITS);

	constructor(lengths: readonly number[]) {
		let code = 0;
		for (let length = 1; length <= MOST_BITS; length++) {
			this.#offsets[length] = code - this.#symbols.length;
			for (const [symbol, own] of lengths.entries()) {
				if (own !== length) continue;
				this.#symbols.push(symbol);
				code++;
			}
			this.#lastCodes[length] = code - 1;
			code *= 2;
		}
		for (let bits = 0; bits < 1 << DIRECT_BITS; bits++) this.#direct[bits] = this.#findLong(bits << (32 - DIRECT_BITS), DIRECT_BITS);
	}

	/** The symbol for the next bits, which begin with the highest one, and the length of its code: `symbol << 5 | length`; 0 if there is none. */
	find(bits: number): number {
		return this.#direct[bits >>> (32 - DIRECT_BITS)]! || this.#findLong(bits, MOST_BITS);
	}

	#findLong(bits: number, most: number): number {
		for (let length = 1; length <= most; length++) {
			const code = bits >>> (32 - length);
			if (code > this.#lastCodes[length]!) continue;
			const symbol = this.#symbols[code - this.#offsets[length]!];
			return symbol === undefined ? 0 : (symbol << 5) | length;
		}
		return 0;
	}
}

export class Bzip2Decompressor implements ByteTransform {
	readonly #input = new BitInput();
	/** What comes next in the input. */
	#state: "start" | "block" | "symbols" | "end" = "start";
	/** The bytes of a block, and later the way through them: `next << 8 | byte`. */
	#block = new Uint32Array(0);
	#streamCrc = 0;

	/** The current block. */
	#blockCrc = 0;
	#isRandom = false;
	#origin = 0;
	#tables: SymbolCodes[] = [];
	/** The number of a table for each group of symbols. */
	#selectors = new Uint8Array(0);
	#group = 0;
	/** All bytes that the block has; the last used one is first. */
	#order: number[] = [];
	#size = 0;
	/** The length of the current run of the first byte, and what its next digit counts. */
	#run = 0;
	#runDigit = 1;
	readonly #symbols = new Uint16Array(GROUP_SIZE);

	push(chunk: Uint8Array): Uint8Array {
		const input = this.#input;
		input.append(chunk);
		const output: Uint8Array[] = [];
		for (;;) {
			if (this.#state === "end") {
				if (input.isEmpty) break;
				throw new DbError(
					"BZIP2_STREAM_DECODER_FAILED",
					`bzip2 decoder finished, but input stream has not exceeded: error code: ${STREAM_END}`,
				);
			}
			const { bit } = input;
			if (!this.#step(output)) {
				input.bit = bit;
				break;
			}
		}
		return output.length === 0 ? NO_BYTES : joinBytes(output);
	}

	finish(): Uint8Array {
		if (this.#state !== "end") throw new DbError("UNEXPECTED_END_OF_FILE", "Unexpected end of bzip2 archive");
		return NO_BYTES;
	}

	/** Does the next part, or gives false if it is not there yet. */
	#step(output: Uint8Array[]): boolean {
		if (this.#input.isEmpty) return false;
		if (this.#state === "start") return this.#readStart();
		if (this.#state === "block") return this.#readHeader();
		return this.#readGroup(output);
	}

	#readStart(): boolean {
		const input = this.#input;
		for (const char of "BZh") {
			const byte = input.readHigh(8);
			if (input.isShort) return false;
			if (byte !== char.charCodeAt(0)) failed(MAGIC_ERROR);
		}
		const level = input.readHigh(8) - 0x30;
		if (input.isShort) return false;
		if (level < 1 || level > 9) failed(MAGIC_ERROR);
		this.#block = new Uint32Array(level * BLOCK_UNIT);
		this.#state = "block";
		return true;
	}

	/** Reads all that comes before the symbols of a block, or the end. */
	#readHeader(): boolean {
		const input = this.#input;
		const first = input.readHigh(8);
		if (input.isShort) return false;
		const isEnd = first === END_MAGIC[0];
		const magic = isEnd ? END_MAGIC : BLOCK_MAGIC;
		if (first !== magic[0]) failed();
		for (const wanted of magic.slice(1)) {
			const byte = input.readHigh(8);
			if (input.isShort) return false;
			if (byte !== wanted) failed();
		}
		const crc = (input.readHigh(16) << 16) | input.readHigh(16);
		if (isEnd) {
			if (input.isShort) return false;
			if (crc !== this.#streamCrc) failed();
			input.skipToByte();
			this.#state = "end";
			return true;
		}
		this.#blockCrc = crc;
		this.#isRandom = input.readHigh(1) === 1;
		this.#origin = input.readHigh(24);
		const isDone = this.#readBytes() && this.#readSelectors() && this.#readTables();
		if (isDone) {
			this.#state = "symbols";
			this.#group = 0;
			this.#size = 0;
			this.#run = 0;
			this.#runDigit = 1;
		}
		return isDone;
	}

	/** Reads which bytes there are: 16 bits for the groups of 16 bytes, and 16 more for each group. */
	#readBytes(): boolean {
		const input = this.#input;
		const groups = input.readHigh(16);
		this.#order = [];
		for (let group = 0; group < 16; group++) {
			if (((groups << group) & 0x8000) === 0) continue;
			const bytes = input.readHigh(16);
			for (let i = 0; i < 16; i++) if ((bytes << i) & 0x8000) this.#order.push(16 * group + i);
		}
		if (input.isShort) return false;
		if (this.#order.length === 0) failed();
		return true;
	}

	#readSelectors(): boolean {
		const input = this.#input;
		const tables = input.readHigh(3);
		const count = input.readHigh(15);
		if (input.isShort) return false;
		if (tables < 2 || tables > MOST_TABLES || count < 1) failed();
		const order = Array.from({ length: tables }, (_, i) => i);
		const selectors = new Uint8Array(count);
		for (let i = 0; i < count; i++) {
			let place = 0;
			while (input.readHigh(1) === 1) if (++place >= tables) return input.isShort ? false : failed();
			if (input.isShort) return false;
			const [table] = order.splice(place, 1);
			order.unshift(table!);
			selectors[i] = table!;
		}
		this.#selectors = selectors.subarray(0, MOST_SELECTORS);
		this.#tables.length = tables;
		return true;
	}

	/** Reads the lengths of the codes; each one says how it differs from the one before. */
	#readTables(): boolean {
		const input = this.#input;
		const symbols = this.#order.length + 2;
		for (let table = 0; table < this.#tables.length; table++) {
			let length = input.readHigh(5);
			const lengths: number[] = [];
			while (lengths.length < symbols) {
				if (input.isShort) return false;
				if (length < 1 || length > MOST_BITS) failed();
				if (input.readHigh(1) === 0) lengths.push(length);
				else length += input.readHigh(1) === 0 ? 1 : -1;
			}
			if (input.isShort) return false;
			this.#tables[table] = new SymbolCodes(lengths);
		}
		return true;
	}

	#readGroup(output: Uint8Array[]): boolean {
		const input = this.#input;
		const symbols = this.#symbols;
		const codes = this.#tables[this.#selectors[this.#group]!];
		if (!codes) failed();
		const last = this.#order.length + 1;
		let count = 0;
		while (count < GROUP_SIZE) {
			const entry = codes.find(input.peekHigh());
			input.bit += entry & 31;
			if (entry === 0 && input.end - input.bit >= MOST_BITS) failed();
			if (entry === 0 || input.isShort) return false;
			symbols[count++] = entry >>> 5;
			if (entry >>> 5 === last) break;
		}
		this.#group++;
		if (this.#takeSymbols(count, last)) {
			this.#endRun();
			output.push(this.#finishBlock());
			this.#state = "block";
		}
		return true;
	}

	/** Turns symbols into bytes of the block. Gives true at the end of it. */
	#takeSymbols(count: number, last: number): boolean {
		const block = this.#block;
		const order = this.#order;
		for (let i = 0; i < count; i++) {
			const symbol = this.#symbols[i]!;
			if (symbol <= RUN_B) {
				if (this.#runDigit >= 1 << 21) failed();
				this.#run += this.#runDigit << symbol;
				this.#runDigit *= 2;
				continue;
			}
			if (this.#run > 0) this.#endRun();
			if (symbol === last) return true;
			if (this.#size >= block.length) failed();
			const place = symbol - 1;
			const byte = order[place]!;
			for (let k = place; k > 0; k--) order[k] = order[k - 1]!;
			order[0] = byte;
			block[this.#size++] = byte;
		}
		return false;
	}

	#endRun(): void {
		const end = this.#size + this.#run;
		if (end > this.#block.length) failed();
		this.#block.fill(this.#order[0]!, this.#size, end);
		this.#size = end;
		this.#run = 0;
		this.#runDigit = 1;
	}

	/** Undoes the sorting of the block and the runs in it. */
	#finishBlock(): Uint8Array {
		const block = this.#block;
		const size = this.#size;
		if (this.#origin >= size) failed();
		const next = new Uint32Array(257);
		for (let i = 0; i < size; i++) next[block[i]! + 1]!++;
		for (let i = 0; i < 256; i++) next[i + 1]! += next[i]!;
		for (let i = 0; i < size; i++) block[next[block[i]! & 255]!++]! |= i << 8;
		const flips = this.#isRandom ? randomFlips(size) : undefined;
		let output = new Uint8Array(size + (size >> 2) + 256);
		let at = 0;
		let entry = block[this.#origin]!;
		let last = -1;
		let run = 0;
		for (let i = 0; i < size; i++) {
			entry = block[entry >>> 8]!;
			const byte = (entry & 255) ^ (flips ? flips[i]! : 0);
			if (at + 256 > output.length) {
				const longer = new Uint8Array(output.length * 2);
				longer.set(output);
				output = longer;
			}
			if (run === 4) {
				// Four equal bytes are followed by the number of the other ones.
				output.fill(last, at, at + byte);
				at += byte;
				run = 0;
				last = -1;
				continue;
			}
			run = byte === last ? run + 1 : 1;
			last = byte;
			output[at++] = byte;
		}
		const crc = ~updateCrc(-1, output, 0, at);
		if (crc !== this.#blockCrc) failed();
		this.#streamCrc = addToStreamCrc(this.#streamCrc, crc);
		return output.subarray(0, at);
	}
}

/** For each byte of a block 1 if its lowest bit was changed. */
export function randomFlips(size: number): Uint8Array {
	const flips = new Uint8Array(size);
	let at = -2;
	for (let i = 0; at < size; i = (i + 1) % randomDistances.length) {
		at += randomDistances[i]!;
		if (at < size) flips[at] = 1;
	}
	return flips;
}
