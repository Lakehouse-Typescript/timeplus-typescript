/** Compression to bzip2. */
import { huffmanLengths } from "../huffman.ts";
import type { ByteTransform } from "../transform.ts";
import { BitOutput } from "./bit-output.ts";
import { sortRotations } from "./block-sort.ts";
import { addToStreamCrc, BLOCK_MAGIC, BLOCK_UNIT, END_MAGIC, GROUP_SIZE, MOST_TABLES, RUN_A, RUN_B, updateCrc } from "./bzip2-format.ts";

const MOST_BITS = 17;
/** How often the tables are fitted to the groups that chose them. */
const ROUNDS = 4;
/** With more symbols more tables pay off. */
const tableSteps = [200, 600, 1200, 2400];
const LONGEST_RUN = 255;

export class Bzip2Compressor implements ByteTransform {
	readonly #output = new BitOutput();
	readonly #block: Uint8Array;
	#size = 0;
	/** The run of equal bytes that is not in the block yet. */
	#byte = -1;
	#run = 0;
	#blockCrc = -1;
	#streamCrc = 0;

	constructor(level = 9) {
		const blocks = Math.min(Math.max(level, 1), 9);
		this.#block = new Uint8Array(blocks * BLOCK_UNIT);
		for (const char of `BZh${blocks}`) this.#output.writeHigh(char.charCodeAt(0), 8);
	}

	push(chunk: Uint8Array): Uint8Array {
		// A run takes up to five bytes.
		const limit = this.#block.length - 19;
		let from = 0;
		for (let i = 0; i < chunk.length; i++) {
			const byte = chunk[i]!;
			if (byte === this.#byte && this.#run < LONGEST_RUN) {
				this.#run++;
				continue;
			}
			this.#endRun();
			if (this.#size >= limit) {
				this.#blockCrc = updateCrc(this.#blockCrc, chunk, from, i);
				from = i;
				this.#writeBlock();
			}
			this.#byte = byte;
			this.#run = 1;
		}
		this.#blockCrc = updateCrc(this.#blockCrc, chunk, from, chunk.length);
		return this.#output.take();
	}

	finish(): Uint8Array {
		this.#endRun();
		if (this.#size > 0) this.#writeBlock();
		const output = this.#output;
		for (const byte of END_MAGIC) output.writeHigh(byte, 8);
		this.#writeCrc(this.#streamCrc);
		output.alignHigh();
		return output.take();
	}

	#writeCrc(crc: number): void {
		this.#output.writeHigh(crc >>> 16, 16);
		this.#output.writeHigh(crc & 0xffff, 16);
	}

	/** Puts the run into the block: up to four bytes, and behind four the number of the other ones. */
	#endRun(): void {
		const written = Math.min(this.#run, 4);
		this.#block.fill(this.#byte, this.#size, this.#size + written);
		this.#size += written;
		if (written === 4) this.#block[this.#size++] = this.#run - 4;
		this.#run = 0;
	}

	#writeBlock(): void {
		const block = this.#block;
		const size = this.#size;
		const output = this.#output;
		output.reserve(2 * size + 40_000);
		const crc = ~this.#blockCrc;
		this.#streamCrc = addToStreamCrc(this.#streamCrc, crc);
		for (const byte of BLOCK_MAGIC) output.writeHigh(byte, 8);
		this.#writeCrc(crc);
		output.writeHigh(0, 1);
		const order = sortRotations(block, size);
		output.writeHigh(order.indexOf(0), 24);

		const used = new Uint8Array(256);
		for (let i = 0; i < size; i++) used[block[i]!] = 1;
		const groups = Array.from({ length: 16 }, (_, group) => bitsOf(used.subarray(16 * group, 16 * group + 16)));
		output.writeHigh(bitsOf(groups), 16);
		for (const group of groups) if (group > 0) output.writeHigh(group, 16);

		const bytes = Array.from(used.keys()).filter((byte) => used[byte]);
		const symbols = toSymbols(block, size, order, bytes);
		writeSymbols(output, symbols, bytes.length + 2);
		this.#size = 0;
		this.#blockCrc = -1;
	}
}

/** One bit for each value that is not 0, the first one highest. */
const bitsOf = (values: ArrayLike<number>): number => Array.from(values).reduce((bits, value) => 2 * bits + (value ? 1 : 0), 0);

/** Takes the last byte of each rotation and writes its place in a list where the last used byte is first. Zeros are counted. */
function toSymbols(block: Uint8Array, size: number, starts: Int32Array, bytes: readonly number[]): Uint16Array {
	const list = Uint8Array.from(bytes);
	const symbols = new Uint16Array(size + 1);
	let count = 0;
	let zeros = 0;
	const endZeros = () => {
		// The digits are 1 and 2 instead of 0 and 1.
		for (; zeros > 0; zeros = (zeros - 1) >> 1) symbols[count++] = zeros & 1 ? RUN_A : RUN_B;
	};
	for (let i = 0; i < size; i++) {
		const start = starts[i]!;
		const byte = block[start === 0 ? size - 1 : start - 1]!;
		if (list[0] === byte) {
			zeros++;
			continue;
		}
		endZeros();
		let place = 0;
		let moved = byte;
		do {
			const other = list[place]!;
			list[place++] = moved;
			moved = other;
		} while (moved !== byte);
		symbols[count++] = place;
	}
	endZeros();
	symbols[count++] = bytes.length + 1;
	return symbols.subarray(0, count);
}

/** Writes the tables, which table each group of symbols uses, and the symbols. */
function writeSymbols(output: BitOutput, symbols: Uint16Array, kinds: number): void {
	const tables = tableSteps.filter((step) => symbols.length >= step).length + 2;
	const { lengths, selectors } = chooseTables(symbols, kinds, Math.min(tables, MOST_TABLES));
	output.writeHigh(lengths.length, 3);
	output.writeHigh(selectors.length, 15);
	const order = Array.from(lengths.keys());
	for (const table of selectors) {
		const place = order.indexOf(table);
		order.splice(place, 1);
		order.unshift(table);
		output.writeHigh((1 << (place + 1)) - 2, place + 1);
	}
	for (const table of lengths) {
		let current = table[0]!;
		output.writeHigh(current, 5);
		for (const length of table) {
			for (; current < length; current++) output.writeHigh(0b10, 2);
			for (; current > length; current--) output.writeHigh(0b11, 2);
			output.writeHigh(0, 1);
		}
	}
	const codes = lengths.map(codesOf);
	for (let i = 0; i < symbols.length; i++) {
		const table = selectors[Math.floor(i / GROUP_SIZE)]!;
		output.writeHigh(codes[table]![symbols[i]!]!, lengths[table]![symbols[i]!]!);
	}
}

/** The codes for some lengths; shorter codes come first. */
function codesOf(lengths: Uint8Array): Uint32Array {
	const codes = new Uint32Array(lengths.length);
	let code = 0;
	for (let length = 1; length <= MOST_BITS; length++) {
		for (const [symbol, own] of lengths.entries()) if (own === length) codes[symbol] = code++;
		code *= 2;
	}
	return codes;
}

/** Finds a good set of tables. Each one starts with a part of the symbols, and is then made for the groups for which it was the best. */
function chooseTables(symbols: Uint16Array, kinds: number, tables: number): { lengths: Uint8Array[]; selectors: Uint8Array } {
	const total = new Uint32Array(kinds);
	for (const symbol of symbols) total[symbol]!++;
	let lengths: Uint8Array[] = [];
	let left = symbols.length;
	let first = 0;
	for (let table = tables; table > 0; table--) {
		let sum = 0;
		let end = first;
		while (end < kinds && (sum < left / table || end === first)) sum += total[end++]!;
		const [from, to] = [first, end];
		lengths.push(new Uint8Array(kinds).map((_, symbol) => (symbol >= from && symbol < to ? 1 : 15)));
		left -= sum;
		first = end;
	}
	const selectors = new Uint8Array(Math.ceil(symbols.length / GROUP_SIZE));
	for (let round = 0; round < ROUNDS; round++) {
		const counts = lengths.map(() => new Uint32Array(kinds));
		for (let group = 0; group < selectors.length; group++) {
			const start = group * GROUP_SIZE;
			const end = Math.min(start + GROUP_SIZE, symbols.length);
			let best = 0;
			let bestCost = Number.POSITIVE_INFINITY;
			for (let table = 0; table < tables; table++) {
				const own = lengths[table]!;
				let cost = 0;
				for (let i = start; i < end; i++) cost += own[symbols[i]!]!;
				if (cost < bestCost) {
					best = table;
					bestCost = cost;
				}
			}
			selectors[group] = best;
			const own = counts[best]!;
			for (let i = start; i < end; i++) own[symbols[i]!]!++;
		}
		// Every symbol needs a code in every table, also the ones that do not occur.
		lengths = counts.map((own) =>
			huffmanLengths(
				own.map((count) => count * 256 || 1),
				kinds,
				MOST_BITS,
			),
		);
	}
	return { lengths, selectors };
}
