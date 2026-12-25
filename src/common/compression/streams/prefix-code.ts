/** Codes of up to this many bits are found with one look into a table. */
const DIRECT_BITS = 11;
const DIRECT_MASK = (1 << DIRECT_BITS) - 1;
const MAX_BITS = 15;

/** The Huffman codes of deflate and brotli: known by the lengths of the codes, with the first bit of a code as the lowest one. */
export class PrefixCode {
	/** For the next bits: `symbol << 4 | length`. */
	readonly #direct = new Uint16Array(1 << DIRECT_BITS);
	/** How many codes there are of each length. */
	readonly #counts = new Uint16Array(MAX_BITS + 1);
	/** Symbols in the order of their codes. */
	readonly #symbols: Uint16Array;

	constructor(symbols: number) {
		this.#symbols = new Uint16Array(symbols);
	}

	/** Takes the lengths of all codes. Gives the part of the possible codes that is left: 0 if all are used, less if there are too many. */
	build(lengths: Uint8Array, start = 0, end: number = lengths.length): number {
		const counts = this.#counts.fill(0);
		const symbols = this.#symbols;
		const direct = this.#direct.fill(0);
		for (let i = start; i < end; i++) counts[lengths[i]!]!++;
		counts[0] = 0;
		let left = 1;
		const next = new Uint16Array(MAX_BITS + 2);
		for (let length = 1; length <= MAX_BITS; length++) {
			left = 2 * left - counts[length]!;
			if (left < 0) return left;
			next[length + 1] = next[length]! + counts[length]!;
		}
		for (let i = start; i < end; i++) {
			const length = lengths[i]!;
			if (length > 0) symbols[next[length]!++] = i - start;
		}
		let code = 0;
		let at = 0;
		for (let length = 1; length <= DIRECT_BITS; length++) {
			for (let i = counts[length]!; i > 0; i--) {
				const entry = (symbols[at++]! << 4) | length;
				const step = 1 << length;
				for (let k = reverseBits(code, length); k < 1 << DIRECT_BITS; k += step) direct[k] = entry;
				code++;
			}
			code <<= 1;
		}
		return left / 2 ** MAX_BITS;
	}

	/** Makes a code of a single symbol, which takes no bits. */
	buildSingle(symbol: number): void {
		this.#counts.fill(0);
		this.#direct.fill(symbol << 4);
	}

	/** The next symbol and the length of its code, as `symbol << 4 | length`; 0 for bits that are no code. */
	find(bits: number): number {
		return this.#direct[bits & DIRECT_MASK]! || this.#findLong(bits);
	}

	#findLong(bits: number): number {
		const counts = this.#counts;
		let code = 0;
		let first = 0;
		let index = 0;
		for (let length = 1; length <= MAX_BITS; length++) {
			code |= (bits >>> (length - 1)) & 1;
			const count = counts[length]!;
			if (code - first < count) return (this.#symbols[index + code - first]! << 4) | length;
			index += count;
			first = (first + count) << 1;
			code <<= 1;
		}
		return 0;
	}
}

export function reverseBits(code: number, count: number): number {
	let reversed = 0;
	for (let i = 0; i < count; i++) reversed |= ((code >>> i) & 1) << (count - 1 - i);
	return reversed;
}
