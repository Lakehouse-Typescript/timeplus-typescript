/** Decompression of brotli (RFC 7932). */
import { DbError } from "../../errors.ts";
import { type ByteTransform, OutputWindow } from "../transform.ts";
import { BitInput } from "./bit-input.ts";
import { MAX_WORD, writeWord } from "./brotli-dictionary.ts";
import { PrefixCode } from "./prefix-code.ts";

function failed(): never {
	throw new DbError("BROTLI_READ_FAILED", "brotli decode error");
}

const codeLengthOrder = [1, 2, 3, 4, 0, 5, 17, 6, 16, 7, 8, 9, 10, 11, 12, 13, 14, 15];
/** For the next four bits: the length of a code for lengths of codes, and how many bits say so. */
const lengthOfCode = [0, 4, 3, 2, 0, 4, 3, 1, 0, 4, 3, 2, 0, 4, 3, 5];
const bitsOfLength = [2, 2, 2, 3, 2, 2, 2, 4, 2, 2, 2, 3, 2, 2, 2, 4];

const blockSizeBits = [2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 6, 6, 7, 8, 9, 10, 11, 12, 13, 24];
const insertBits = [0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 12, 14, 24];
const copyBits = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 24];

/** The first value of each code, when every code covers the values of its extra bits. */
function basesOf(bits: readonly number[], first: number): number[] {
	const bases: number[] = [];
	for (const count of bits) {
		bases.push(first);
		first += 2 ** count;
	}
	return bases;
}

const blockSizeBases = basesOf(blockSizeBits, 1);
const insertBases = basesOf(insertBits, 0);
const copyBases = basesOf(copyBits, 2);

/** Command symbols come in groups of 64. These are the first insert and the first copy code of each group. */
const insertGroups = [0, 0, 0, 0, 8, 8, 0, 16, 8, 16, 16];
const copyGroups = [0, 8, 0, 8, 0, 8, 16, 0, 16, 8, 16];
const COMMANDS = 704;
/** Commands below this one take the last distance again. */
const COMMANDS_WITHOUT_DISTANCE = 128;

/** Distance codes 4 to 15: one of the last two distances and a little more or less. */
const nearDistances = [-1, 1, -2, 2, -3, 3];
const DISTANCES = 16 + (15 << 3) + (48 << 3);

/** Characters that lead to the same context when they are the last byte. The context is four times the place in the list. */
const similarCharacters = [
	"\t\n\r",
	" ",
	"!#$&*+-/?@\\^_`|~",
	"\"'",
	"%",
	"(<[{",
	")>]}",
	",:;",
	".",
	"=",
	"0123456789",
	"AEIOU",
	"BCDFGHJKLMNPQRSTVWXYZ",
	"aeiou",
	"bcdfghjklmnpqrstvwxyz",
];

/** How a byte counts as the one before the last. */
function kindOf(byte: number): number {
	if (byte >= 0x80) return byte < 0xe0 ? 0 : 2;
	if (byte <= 0x20 || byte === 0x7f) return 0;
	const char = String.fromCharCode(byte);
	return /[0-9A-Z]/.test(char) ? 2 : /[a-z]/.test(char) ? 3 : 1;
}

/**
 * Contexts of literals. Each of the four modes has 256 numbers for the last byte and 256 for the one before it, which are combined with "or".
 */
const contexts = new Uint8Array(4 * 512);
for (let byte = 0; byte < 256; byte++) {
	contexts[byte] = byte & 63;
	contexts[512 + byte] = byte >>> 2;
	const group = similarCharacters.findIndex((characters) => characters.includes(String.fromCharCode(byte)));
	contexts[1024 + byte] = byte < 0x80 ? 4 * (group + 1) : (byte & 1) + (byte < 0xc0 ? 0 : 2);
	contexts[1024 + 256 + byte] = kindOf(byte);
	const size = [1, 16, 64, 128, 192, 240, 255].filter((first) => byte >= first).length;
	contexts[1536 + byte] = size << 3;
	contexts[1536 + 256 + byte] = size;
}

/** The three sorts of codes. Each has blocks of its own, whose type says which codes are in use. */
const LITERAL = 0;
const COMMAND = 1;
const DISTANCE = 2;
/** The size of a block that lasts until the end. */
const ENDLESS = 1 << 24;

/** No single step reads more bits than this. */
const STEP_BITS = 128;
/** Literals that are written at once. */
const MOST_LITERALS = 1 << 16;

/** Prefix codes that are used again for the next meta-block. */
class CodeSet {
	readonly codes: PrefixCode[] = [];
	readonly #symbols: number;

	constructor(symbols: number) {
		this.#symbols = symbols;
	}

	at(index: number): PrefixCode {
		this.codes[index] ??= new PrefixCode(this.#symbols);
		return this.codes[index];
	}
}

export class BrotliDecompressor implements ByteTransform {
	readonly #input = new BitInput();
	readonly #window = new OutputWindow();
	#windowBits = 0;
	/** What comes next in the input. */
	#state: "start" | "header" | "stored" | "skipped" | "command" | "literals" | "match" | "end" = "start";
	#isLast = false;
	/** Bytes that are left in the meta-block. */
	#left = 0;

	/** For each sort of codes: the types of its blocks, the current and the previous one, and how much is left of the current block. */
	readonly #typeCounts = new Int32Array(3);
	readonly #types = new Int32Array(3);
	readonly #previousTypes = new Int32Array(3);
	readonly #sizes = new Int32Array(3);
	readonly #typeCodes = new CodeSet(256 + 2);
	readonly #sizeCodes = new CodeSet(blockSizeBits.length);

	readonly #codes = [new CodeSet(256), new CodeSet(COMMANDS), new CodeSet(DISTANCES)] as const;
	readonly #mapCode = new PrefixCode(256 + 16);
	readonly #lengthCode = new PrefixCode(18);
	readonly #lengths = new Uint8Array(COMMANDS);
	/** For each type of a block: the start of its contexts. */
	#modes = new Uint16Array(0);
	/** For each type and context: the number of a code. */
	#literalMap: Uint8Array = new Uint8Array(0);
	#distanceMap: Uint8Array = new Uint8Array(0);
	#postfixBits = 0;
	#directDistances = 0;

	/** The current command: literals that are left, and the size of the match behind them. */
	#literals = 0;
	#match = 0;
	#takesLastDistance = false;
	/** The last distance comes first. */
	readonly #distances = [4, 11, 15, 16];

	push(chunk: Uint8Array): Uint8Array {
		this.#input.append(chunk);
		while (this.#step()) {}
		return this.#window.take();
	}

	finish(): Uint8Array {
		if (this.#state !== "end") failed();
		return this.#window.take();
	}

	/** Does the next part, or gives false if it is not there yet. */
	#step(): boolean {
		const input = this.#input;
		switch (this.#state) {
			case "start":
				return this.#attempt(() => this.#readWindowBits());
			case "header":
				return this.#attempt(() => this.#readHeader());
			case "stored":
				return this.#copyStored();
			case "skipped":
				return this.#skip();
			case "end":
				if (!input.isEmpty) failed();
				return false;
			default:
				return this.#decode();
		}
	}

	/** Does something that can start again when more of the input is there. Errors do not count if they come from bits behind the end. */
	#attempt(read: () => void): boolean {
		const input = this.#input;
		const { bit } = input;
		const state = this.#state;
		if (input.isEmpty) return false;
		try {
			read();
		} catch (error) {
			if (!input.isShort) throw error;
		}
		if (!input.isShort) return true;
		input.bit = bit;
		this.#state = state;
		return false;
	}

	#readWindowBits(): void {
		const input = this.#input;
		this.#state = "header";
		this.#windowBits = 16;
		if (input.read(1) === 0) return;
		const more = input.read(3);
		if (more > 0) this.#windowBits = 17 + more;
		else {
			const less = input.read(3);
			if (less === 1) failed();
			this.#windowBits = less === 0 ? 17 : 8 + less;
		}
	}

	/** Moves to the next byte. The bits before it have to be zeros. */
	#toByte(): void {
		if (this.#input.read(-this.#input.bit & 7) !== 0) failed();
	}

	#endBlock(): void {
		this.#state = this.#isLast ? "end" : "header";
		if (this.#isLast) this.#attempt(() => this.#toByte());
	}

	#readHeader(): void {
		const input = this.#input;
		this.#isLast = input.read(1) === 1;
		if (this.#isLast && input.read(1) === 1) {
			this.#toByte();
			this.#state = "end";
			return;
		}
		const nibbles = input.read(2) + 4;
		if (nibbles === 7) {
			if (input.read(1) === 1) failed();
			const bytes = input.read(2);
			this.#left = bytes === 0 ? 0 : input.read(8 * bytes) + 1;
			if (bytes > 1 && (this.#left - 1) >>> (8 * (bytes - 1)) === 0) failed();
			this.#toByte();
			this.#state = "skipped";
			return;
		}
		this.#left = input.read(4 * nibbles) + 1;
		if (nibbles > 4 && (this.#left - 1) >>> (4 * (nibbles - 1)) === 0) failed();
		if (!this.#isLast && input.read(1) === 1) {
			this.#toByte();
			this.#state = "stored";
			return;
		}
		this.#readTables();
		this.#state = "command";
	}

	/** Everything that says how to read the commands. */
	#readTables(): void {
		const input = this.#input;
		for (const sort of [LITERAL, COMMAND, DISTANCE]) {
			const count = this.#readCount();
			this.#typeCounts[sort] = count;
			this.#types[sort] = 0;
			this.#previousTypes[sort] = 1;
			this.#sizes[sort] = ENDLESS;
			if (count === 1) continue;
			this.#readCode(this.#typeCodes.at(sort), count + 2);
			this.#readCode(this.#sizeCodes.at(sort), blockSizeBits.length);
			this.#sizes[sort] = this.#readBlockSize(sort);
		}
		this.#postfixBits = input.read(2);
		this.#directDistances = input.read(4) << this.#postfixBits;
		this.#modes = Uint16Array.from({ length: this.#typeCounts[LITERAL]! }, () => 512 * input.read(2));
		const literalCodes = this.#readCount();
		this.#literalMap = this.#readMap(64 * this.#typeCounts[LITERAL]!, literalCodes);
		const distanceCodes = this.#readCount();
		this.#distanceMap = this.#readMap(4 * this.#typeCounts[DISTANCE]!, distanceCodes);
		const distances = 16 + this.#directDistances + (48 << this.#postfixBits);
		for (let i = 0; i < literalCodes; i++) this.#readCode(this.#codes[LITERAL].at(i), 256);
		for (let i = 0; i < this.#typeCounts[COMMAND]!; i++) this.#readCode(this.#codes[COMMAND].at(i), COMMANDS);
		for (let i = 0; i < distanceCodes; i++) this.#readCode(this.#codes[DISTANCE].at(i), distances);
	}

	/** A number from 1 to 256. */
	#readCount(): number {
		const input = this.#input;
		if (input.read(1) === 0) return 1;
		const bits = input.read(3);
		return (1 << bits) + input.read(bits) + 1;
	}

	/** The number of the code for each context: zeros are counted, and numbers may stand for the places in a list where the last one is first. */
	#readMap(size: number, codes: number): Uint8Array {
		const map = new Uint8Array(size);
		if (codes === 1) return map;
		const input = this.#input;
		const zeroCodes = input.read(1) === 0 ? 0 : input.read(4) + 1;
		this.#readCode(this.#mapCode, codes + zeroCodes);
		for (let i = 0; i < size; ) {
			const symbol = this.#readSymbol(this.#mapCode);
			if (symbol === 0) i++;
			else if (symbol > zeroCodes) map[i++] = symbol - zeroCodes;
			else {
				i += (1 << symbol) + input.read(symbol);
				if (i > size) failed();
			}
		}
		if (input.read(1) === 1) {
			const order = Array.from({ length: 256 }, (_, i) => i);
			for (let i = 0; i < size; i++) {
				const [code] = order.splice(map[i]!, 1);
				order.unshift(code!);
				map[i] = code!;
			}
		}
		return map;
	}

	#readSymbol(code: PrefixCode): number {
		const entry = code.find(this.#input.peek());
		this.#input.bit += entry & 15;
		return entry >>> 4;
	}

	#readCode(code: PrefixCode, symbols: number): void {
		const input = this.#input;
		const lengths = this.#lengths.fill(0);
		const skipped = input.read(2);
		if (skipped === 1) {
			this.#readSimpleCode(code, symbols);
			return;
		}
		const lengthLengths = new Uint8Array(18);
		let free = 32;
		let count = 0;
		let last = 0;
		for (let i = skipped; i < 18 && free > 0; i++) {
			const bits = input.peek() & 15;
			const length = lengthOfCode[bits]!;
			input.bit += bitsOfLength[bits]!;
			if (length === 0) continue;
			last = codeLengthOrder[i]!;
			lengthLengths[last] = length;
			count++;
			free -= 32 >> length;
		}
		if (count === 1) this.#lengthCode.buildSingle(last);
		else if (free !== 0 || this.#lengthCode.build(lengthLengths) !== 0) failed();
		this.#readLengths(symbols);
		code.build(lengths, 0, symbols);
	}

	/** A code of up to four symbols, which are written down one by one. */
	#readSimpleCode(code: PrefixCode, symbols: number): void {
		const input = this.#input;
		const bits = 32 - Math.clz32(symbols - 1);
		const list = Array.from({ length: input.read(2) + 1 }, () => input.read(bits));
		if (list.some((symbol, i) => symbol >= symbols || list.indexOf(symbol) !== i)) failed();
		if (list.length === 1) {
			code.buildSingle(list[0]!);
			return;
		}
		const lengths = list.length === 2 ? [1, 1] : list.length === 3 ? [1, 2, 2] : input.read(1) === 0 ? [2, 2, 2, 2] : [1, 2, 3, 3];
		for (const [i, symbol] of list.entries()) this.#lengths[symbol] = lengths[i]!;
		code.build(this.#lengths, 0, symbols);
	}

	/** The lengths of the codes of all symbols, which are codes themselves. */
	#readLengths(symbols: number): void {
		const lengths = this.#lengths;
		let free = 1 << 15;
		let previous = 8;
		let repeated = 0;
		let count = 0;
		for (let symbol = 0; free > 0; ) {
			if (symbol >= symbols) failed();
			const length = this.#readSymbol(this.#lengthCode);
			if (length < 16) {
				count = 0;
				lengths[symbol++] = length;
				if (length > 0) {
					previous = length;
					free -= (1 << 15) >> length;
				}
				continue;
			}
			// 16 repeats the last length and 17 the length 0. Several of them in a row make up a larger number.
			const value = length === 16 ? previous : 0;
			const bits = length - 14;
			if (value !== repeated) count = 0;
			repeated = value;
			const before = count;
			if (count > 0) count = (count - 2) << bits;
			count += this.#input.read(bits) + 3;
			const end = symbol + count - before;
			if (end > symbols) failed();
			lengths.fill(value, symbol, end);
			if (value > 0) free -= (end - symbol) * ((1 << 15) >> value);
			symbol = end;
		}
		if (free < 0) failed();
	}

	#readBlockSize(sort: number): number {
		const code = this.#readSymbol(this.#sizeCodes.at(sort));
		return blockSizeBases[code]! + this.#input.read(blockSizeBits[code]!);
	}

	#nextBlock(sort: number): void {
		const count = this.#typeCounts[sort]!;
		if (count === 1) {
			this.#sizes[sort] = ENDLESS;
			return;
		}
		const symbol = this.#readSymbol(this.#typeCodes.at(sort));
		const current = this.#types[sort]!;
		const next = symbol === 0 ? this.#previousTypes[sort]! : symbol === 1 ? current + 1 : symbol - 2;
		this.#previousTypes[sort] = current;
		this.#types[sort] = next >= count ? next - count : next;
		this.#sizes[sort] = this.#readBlockSize(sort);
	}

	/** Counts one more symbol of a sort, for which another block may begin. */
	#count(sort: number): void {
		if (this.#sizes[sort] === 0) this.#nextBlock(sort);
		this.#sizes[sort]!--;
	}

	#copyStored(): boolean {
		const input = this.#input;
		const window = this.#window;
		const at = input.bit >>> 3;
		const size = Math.min(this.#left, (input.end >>> 3) - at);
		window.reserve(size, 1 << this.#windowBits);
		window.bytes.set(input.bytes.subarray(at, at + size), window.end);
		window.end += size;
		return this.#passed(size);
	}

	#skip(): boolean {
		return this.#passed(Math.min(this.#left, (this.#input.end - this.#input.bit) >>> 3));
	}

	/** Goes on behind some bytes of a stored block. */
	#passed(size: number): boolean {
		this.#input.bit += 8 * size;
		this.#left -= size;
		if (this.#left > 0) return false;
		this.#endBlock();
		return true;
	}

	/** Follows the commands until the meta-block or the input ends. */
	#decode(): boolean {
		const input = this.#input;
		while (this.#left > 0) {
			const { bit } = input;
			const isNearEnd = input.end - bit < STEP_BITS;
			// Only here can bits be missing, so only here is it needed to remember how the blocks were before.
			const kept = isNearEnd ? [this.#types, this.#previousTypes, this.#sizes].map((numbers) => numbers.slice()) : undefined;
			const isDone =
				this.#state === "command" ? this.#readCommand() : this.#state === "literals" ? this.#writeLiterals(isNearEnd) : this.#copyMatch();
			if (isDone) continue;
			input.bit = bit;
			for (const [i, numbers] of [this.#types, this.#previousTypes, this.#sizes].entries()) numbers.set(kept![i]!);
			return false;
		}
		this.#endBlock();
		return true;
	}

	#readCommand(): boolean {
		const input = this.#input;
		this.#count(COMMAND);
		const symbol = this.#readSymbol(this.#codes[COMMAND].codes[this.#types[COMMAND]!]!);
		const group = symbol >>> 6;
		const insert = insertGroups[group]! + ((symbol >>> 3) & 7);
		const copy = copyGroups[group]! + (symbol & 7);
		const literals = insertBases[insert]! + input.read(insertBits[insert]!);
		const match = copyBases[copy]! + input.read(copyBits[copy]!);
		if (input.isShort) return false;
		if (literals > this.#left) failed();
		this.#literals = literals;
		this.#match = match;
		this.#takesLastDistance = symbol < COMMANDS_WITHOUT_DISTANCE;
		this.#state = literals > 0 ? "literals" : "match";
		return true;
	}

	/** Writes the literals of a command, or as many as there surely are. */
	#writeLiterals(single: boolean): boolean {
		const input = this.#input;
		const window = this.#window;
		const { codes } = this.#codes[LITERAL];
		const sizes = this.#sizes;
		const map = this.#literalMap;
		const most = single ? 1 : Math.min(this.#literals, MOST_LITERALS);
		window.reserve(most, 1 << this.#windowBits);
		const { bytes: out, end: start } = window;
		const { view } = input;
		const sure = input.end - STEP_BITS;
		let { bit } = input;
		let type = this.#types[LITERAL]!;
		let mode = this.#modes[type]!;
		let left = sizes[LITERAL]!;
		let last = start > 0 ? out[start - 1]! : 0;
		let previous = start > 1 ? out[start - 2]! : 0;
		let at = start;
		do {
			if (left === 0) {
				input.bit = bit;
				this.#nextBlock(LITERAL);
				bit = input.bit;
				if (bit > input.end) return false;
				type = this.#types[LITERAL]!;
				mode = this.#modes[type]!;
				left = sizes[LITERAL]!;
			}
			left--;
			const context = contexts[mode + last]! | contexts[mode + 256 + previous]!;
			const entry = codes[map[64 * type + context]!]!.find(view.getInt32(bit >>> 3, true) >>> (bit & 7));
			bit += entry & 15;
			previous = last;
			last = entry >>> 4;
			out[at++] = last;
		} while (at - start < most && bit <= sure);
		if (bit > input.end) return false;
		input.bit = bit;
		sizes[LITERAL] = left;
		window.end = at;
		this.#literals -= at - start;
		this.#left -= at - start;
		// The last command may have no match.
		if (this.#literals === 0) this.#state = this.#left > 0 ? "match" : "command";
		return true;
	}

	/** The distance of the match, or 0 for the last one again. */
	#readDistance(): number {
		const input = this.#input;
		const last = this.#distances;
		this.#count(DISTANCE);
		const map = this.#distanceMap[4 * this.#types[DISTANCE]! + Math.min(this.#match, 5) - 2]!;
		const code = this.#readSymbol(this.#codes[DISTANCE].codes[map]!);
		if (code < 4) return code === 0 ? 0 : last[code]!;
		if (code < 16) return last[code < 10 ? 0 : 1]! + nearDistances[(code - 4) % 6]! || -1;
		const far = code - 16 - this.#directDistances;
		if (far < 0) return code - 15;
		const postfixBits = this.#postfixBits;
		const high = far >>> postfixBits;
		const bits = 1 + (high >>> 1);
		const start = ((2 + (high & 1)) << bits) - 4;
		const low = far & ((1 << postfixBits) - 1);
		return ((start + input.read(bits)) << postfixBits) + low + this.#directDistances + 1;
	}

	#copyMatch(): boolean {
		const window = this.#window;
		const last = this.#distances;
		const size = this.#match;
		const given = this.#takesLastDistance ? 0 : this.#readDistance();
		if (this.#input.isShort) return false;
		if (given < 0) failed();
		const distance = given || last[0]!;
		window.reserve(Math.min(size, this.#left) + MAX_WORD, 1 << this.#windowBits);
		const out = window.bytes;
		const start = window.end;
		const furthest = Math.min((1 << this.#windowBits) - 16, start);
		let end = start + size;
		if (distance > furthest) {
			// What lies before the beginning are the words that everybody knows.
			end = writeWord(size, distance - furthest - 1, out, start);
			if (end < 0) failed();
		} else {
			if (size > this.#left) failed();
			if (given > 0) {
				last.unshift(distance);
				last.pop();
			}
			if (size <= distance && size > 16) out.copyWithin(start, start - distance, end - distance);
			else for (let at = start; at < end; at++) out[at] = out[at - distance]!;
		}
		this.#left -= end - start;
		if (this.#left < 0) failed();
		window.end = end;
		this.#state = "command";
		return true;
	}
}
