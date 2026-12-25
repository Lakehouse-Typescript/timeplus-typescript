/** Compression to deflate: raw, with the frame of zlib or with the one of gzip. */
import { adler32 } from "../../hash/adler.ts";
import { crc32 } from "../../hash/crc.ts";
import { huffmanLengths } from "../huffman.ts";
import type { ByteTransform } from "../transform.ts";
import { BitOutput } from "./bit-output.ts";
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
import type { DeflateFrame } from "./inflate.ts";
import { CompressorInput, MatchFinder } from "./match-finder.ts";
import { reverseBits } from "./prefix-code.ts";

/** Bytes of a block. More do not fit into one that is not compressed. */
const BLOCK_SIZE = 65535;
/** Matches of 3 bytes that are farther away cost more than the bytes themselves. */
const TOO_FAR = 4096;
/** For each level: how many places are tried for a match. From level 4 on, the next place is tried too before a match is used. */
const attemptsOfLevel = [0, 2, 4, 8, 12, 24, 64, 128, 512, 2048];
const FIRST_LAZY_LEVEL = 4;

const lengthSymbols = new Uint8Array(MAX_MATCH + 1);
for (let symbol = 0; symbol < 29; symbol++) lengthSymbols.fill(symbol, lengthBases[symbol]!);

function distanceSymbol(distance: number): number {
	const rest = distance - 1;
	if (rest < 4) return rest;
	const top = 31 - Math.clz32(rest);
	return 2 * top + ((rest >> (top - 1)) & 1);
}

/** Codes of symbols as `code << 4 | length`, with the bits of a code in the order of writing. */
function codesOf(lengths: Uint8Array): Uint32Array {
	const codes = new Uint32Array(lengths.length);
	let code = 0;
	for (let length = 1; length <= 15; length++) {
		for (let i = 0; i < lengths.length; i++) if (lengths[i] === length) codes[i] = (reverseBits(code++, length) << 4) | length;
		code <<= 1;
	}
	return codes;
}

const fixedCodes = { literals: codesOf(fixedLiteralLengths), distances: codesOf(fixedDistanceLengths) };

/** Lengths of codes in the form they are written: pairs of a symbol and the value of its additional bits. */
function packLengths(lengths: Uint8Array): number[] {
	const packed: number[] = [];
	for (let i = 0; i < lengths.length; ) {
		const length = lengths[i]!;
		let count = 1;
		while (i + count < lengths.length && lengths[i + count] === length) count++;
		i += count;
		if (length > 0) {
			packed.push(length, 0);
			count--;
		}
		while (count >= 3) {
			const part = Math.min(count, length > 0 ? 6 : 138);
			if (length > 0) packed.push(16, part - 3);
			else if (part <= 10) packed.push(17, part - 3);
			else packed.push(18, part - 11);
			count -= part;
		}
		for (; count > 0; count--) packed.push(length, 0);
	}
	return packed;
}

const packedBits = [2, 3, 7];

function lastUsed(lengths: Uint8Array, least: number): number {
	let end = lengths.length;
	while (end > least && lengths[end - 1] === 0) end--;
	return end;
}

export class Deflater implements ByteTransform {
	readonly #frame: DeflateFrame;
	readonly #isLazy: boolean;
	readonly #finder: MatchFinder;
	readonly #input: CompressorInput;
	readonly #output = new BitOutput();
	/** The symbols of a block: bytes and lengths, and distances or 0. */
	readonly #values = new Uint16Array(BLOCK_SIZE);
	readonly #distances = new Uint16Array(BLOCK_SIZE);
	#symbols = 0;
	readonly #literalCounts = new Uint32Array(286);
	readonly #distanceCounts = new Uint32Array(30);
	#checksum: number;
	#size = 0;

	constructor(frame: DeflateFrame, level = 6) {
		const attempts = attemptsOfLevel[Math.min(Math.max(level, 1), 9)]!;
		this.#frame = frame;
		this.#isLazy = level >= FIRST_LAZY_LEVEL;
		this.#finder = new MatchFinder(WINDOW_SIZE, attempts, MAX_MATCH);
		this.#input = new CompressorInput(WINDOW_SIZE, BLOCK_SIZE, this.#finder);
		this.#checksum = frame === "zlib" ? 1 : 0;
		if (frame === "gzip") this.#output.writeBytes(Uint8Array.of(0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3));
		else if (frame === "zlib")
			this.#output.writeBytes(Uint8Array.of(0x78, level < 2 ? 0x01 : level < 6 ? 0x5e : level === 6 ? 0x9c : 0xda));
	}

	push(chunk: Uint8Array): Uint8Array {
		if (this.#frame === "gzip") this.#checksum = crc32(chunk, 0, chunk.length, this.#checksum);
		else if (this.#frame === "zlib") this.#checksum = adler32(chunk, 0, chunk.length, this.#checksum);
		this.#size = (this.#size + chunk.length) >>> 0;
		const input = this.#input;
		for (let at = 0; at < chunk.length; ) {
			at += input.fill(chunk, at, BLOCK_SIZE);
			if (input.end - input.start === BLOCK_SIZE) this.#writeBlock(false);
		}
		return this.#output.take();
	}

	finish(): Uint8Array {
		this.#writeBlock(true);
		const output = this.#output;
		output.alignLow();
		if (this.#frame !== "raw") {
			const trailer = new DataView(new ArrayBuffer(8));
			const isGzip = this.#frame === "gzip";
			trailer.setUint32(0, this.#checksum, isGzip);
			trailer.setUint32(4, this.#size, true);
			output.writeBytes(new Uint8Array(trailer.buffer, 0, isGzip ? 8 : 4));
		}
		return output.take();
	}

	#add(value: number, distance: number): void {
		this.#values[this.#symbols] = value;
		this.#distances[this.#symbols++] = distance;
		if (distance === 0) {
			this.#literalCounts[value]!++;
			return;
		}
		this.#literalCounts[END_OF_BLOCK + 1 + lengthSymbols[value]!]!++;
		this.#distanceCounts[distanceSymbol(distance)]!++;
	}

	/** Splits the waiting input into literals and matches. */
	#findSymbols(): void {
		const { bytes, view, start, end } = this.#input;
		const finder = this.#finder;
		this.#symbols = 0;
		this.#literalCounts.fill(0);
		this.#distanceCounts.fill(0);
		const isGood = (length: number) => length > 3 || (length === 3 && finder.distance <= TOO_FAR);
		let at = start;
		let length = 0;
		let isFound = false;
		while (at < end) {
			if (!isFound) length = finder.find(view, at, end);
			isFound = false;
			if (!isGood(length)) {
				this.#add(bytes[at++]!, 0);
				continue;
			}
			const { distance } = finder;
			let entered = at + 1;
			if (this.#isLazy && length < 32 && at + 1 < end) {
				const next = finder.find(view, at + 1, end);
				if (next > length) {
					this.#add(bytes[at++]!, 0);
					length = next;
					isFound = true;
					continue;
				}
				entered++;
			}
			this.#add(length, distance);
			at += length;
			for (; entered < at; entered++) finder.enter(view, entered);
		}
	}

	#writeBlock(isLast: boolean): void {
		const input = this.#input;
		const output = this.#output;
		const size = input.end - input.start;
		if (size === 0) {
			if (isLast) {
				output.write(1 | (1 << 1), 3);
				output.write(0, 7);
			}
			return;
		}
		this.#findSymbols();
		const literalCounts = this.#literalCounts;
		const distanceCounts = this.#distanceCounts;
		literalCounts[END_OF_BLOCK] = 1;
		const allLiterals = huffmanLengths(literalCounts, 286, 15);
		const allDistances = huffmanLengths(distanceCounts, 30, 15);
		const literals = lastUsed(allLiterals, 257);
		const distances = lastUsed(allDistances, 1);
		const both = new Uint8Array(literals + distances);
		both.set(allLiterals.subarray(0, literals));
		both.set(allDistances.subarray(0, distances), literals);
		const packed = packLengths(both);
		const packedCounts = new Uint32Array(19);
		for (let i = 0; i < packed.length; i += 2) packedCounts[packed[i]!]!++;
		const packedLengths = huffmanLengths(packedCounts, 19, 7);
		let codes = 19;
		while (codes > 4 && packedLengths[codeLengthOrder[codes - 1]!] === 0) codes--;

		let headerBits = 14 + 3 * codes;
		for (let i = 0; i < 19; i++) headerBits += packedCounts[i]! * (packedLengths[i]! + (packedBits[i - 16] ?? 0));
		let codedBits = 0;
		let fixedBits = 0;
		for (let i = 0; i < 286; i++) {
			codedBits += literalCounts[i]! * allLiterals[i]!;
			fixedBits += literalCounts[i]! * fixedLiteralLengths[i]!;
		}
		for (let i = 0; i < 30; i++) {
			codedBits += distanceCounts[i]! * allDistances[i]!;
			fixedBits += distanceCounts[i]! * 5;
		}
		let moreBits = 0;
		for (let i = 0; i < 29; i++) moreBits += literalCounts[END_OF_BLOCK + 1 + i]! * lengthBits[i]!;
		for (let i = 0; i < 30; i++) moreBits += distanceCounts[i]! * distanceBits[i]!;

		const isFixed = fixedBits <= headerBits + codedBits;
		const bits = moreBits + (isFixed ? fixedBits : headerBits + codedBits);
		output.reserve(Math.min(size, bits >>> 3) + 16);
		if (bits > 8 * size + 32) {
			output.write(isLast ? 1 : 0, 3);
			output.alignLow();
			output.write(size, 16);
			output.write(~size & 0xffff, 16);
			output.writeBytes(input.bytes.subarray(input.start, input.end));
		} else if (isFixed) {
			output.write((isLast ? 1 : 0) | (1 << 1), 3);
			this.#writeSymbols(fixedCodes.literals, fixedCodes.distances);
		} else {
			output.write((isLast ? 1 : 0) | (2 << 1), 3);
			output.write((literals - 257) | ((distances - 1) << 5) | ((codes - 4) << 10), 14);
			for (let i = 0; i < codes; i++) output.write(packedLengths[codeLengthOrder[i]!]!, 3);
			const packedCodes = codesOf(packedLengths);
			for (let i = 0; i < packed.length; i += 2) {
				const symbol = packed[i]!;
				output.write(packedCodes[symbol]! >>> 4, packedCodes[symbol]! & 15);
				if (symbol >= 16) output.write(packed[i + 1]!, packedBits[symbol - 16]!);
			}
			this.#writeSymbols(codesOf(allLiterals), codesOf(allDistances));
		}
		input.start = input.end;
	}

	#writeSymbols(literals: Uint32Array, distances: Uint32Array): void {
		const output = this.#output;
		const count = this.#symbols;
		for (let i = 0; i < count; i++) {
			const value = this.#values[i]!;
			const distance = this.#distances[i]!;
			if (distance === 0) {
				const code = literals[value]!;
				output.write(code >>> 4, code & 15);
				continue;
			}
			const lengthSymbol = lengthSymbols[value]!;
			const lengthCode = literals[END_OF_BLOCK + 1 + lengthSymbol]!;
			output.write(
				(lengthCode >>> 4) | ((value - lengthBases[lengthSymbol]!) << (lengthCode & 15)),
				(lengthCode & 15) + lengthBits[lengthSymbol]!,
			);
			const symbol = distanceSymbol(distance);
			const code = distances[symbol]!;
			output.write(code >>> 4, code & 15);
			output.write(distance - distanceBases[symbol]!, distanceBits[symbol]!);
		}
		const end = literals[END_OF_BLOCK]!;
		output.write(end >>> 4, end & 15);
	}
}
