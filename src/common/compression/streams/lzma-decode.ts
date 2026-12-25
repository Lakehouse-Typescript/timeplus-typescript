/** Decompression of LZMA2, the inside of xz. */
import type { OutputWindow } from "../transform.ts";
import {
	AFTER_MATCH,
	afterLiteral,
	afterMatch,
	afterRepeat,
	afterShortRepeat,
	DISTANCE_ALIGN,
	DISTANCE_SLOT,
	DISTANCE_SPECIAL,
	IS_LONG_REPEAT,
	IS_MATCH,
	IS_REPEAT,
	IS_REPEAT_0,
	IS_REPEAT_1,
	IS_REPEAT_2,
	LENGTH_HIGH,
	LENGTH_LOW,
	LENGTH_MIDDLE,
	LITERAL,
	LITERAL_SIZE,
	type LzmaProperties,
	MATCH_LENGTH,
	newProbabilities,
	POSITION_STATES,
	PROBABILITY_BITS,
	PROBABILITY_ONE,
	PROBABILITY_SHIFT,
	REPEAT_LENGTH,
} from "./lzma-model.ts";

/** Turns numbers around so that a comparison as signed numbers is one of unsigned numbers. */
const SIGN = 1 << 31;

const noProperties: LzmaProperties = { literalBits: 0, literalPositionBits: 0, positionBits: 0 };

export class Lzma2Decoder {
	readonly #window: OutputWindow;
	readonly #dictionarySize: number;
	readonly #wrong: () => never;
	#properties = noProperties;
	#probabilities: Uint16Array = new Uint16Array(0);
	#state = 0;
	/** The last distances, less 1. */
	#repeats = [0, 0, 0, 0];
	/** Bytes since the dictionary was empty. */
	#position = 0;
	#needsDictionary = true;
	#needsProperties = true;

	/** The range decoder. */
	#bytes: Uint8Array = new Uint8Array(0);
	#at = 0;
	#range = 0;
	#code = 0;

	/** `wrong` throws the error for damaged data. */
	constructor(window: OutputWindow, dictionarySize: number, wrong: () => never) {
		this.#window = window;
		this.#dictionarySize = dictionarySize;
		this.#wrong = wrong;
	}

	/** Decodes the next chunk of `bytes[start, end)`. Gives its size, 0 if it is not there completely, and -1 for the mark of the end. */
	decode(bytes: Uint8Array, start: number, end: number): number {
		if (start === end) return 0;
		const control = bytes[start]!;
		if (control === 0) return -1;
		if (control >= 0xe0 || control === 1) {
			this.#needsDictionary = false;
			this.#needsProperties = true;
		} else if (this.#needsDictionary) this.#wrong();
		const isPacked = control >= 0x80;
		if (!isPacked && control > 2) this.#wrong();
		const hasProperties = control >= 0xc0;
		if (isPacked && !hasProperties && this.#needsProperties) this.#wrong();
		const header = !isPacked ? 3 : hasProperties ? 6 : 5;
		if (end - start < header) return 0;
		const size = (isPacked ? (control & 31) << 16 : 0) + bytes[start + 1]! * 256 + bytes[start + 2]! + 1;
		const packed = isPacked ? bytes[start + 3]! * 256 + bytes[start + 4]! + 1 : size;
		if (end - start < header + packed) return 0;
		const window = this.#window;
		window.reserve(size, this.#dictionarySize);
		if (control >= 0xe0 || control === 1) {
			window.floor = window.end;
			this.#position = 0;
		}
		const from = start + header;
		if (!isPacked) {
			window.bytes.set(bytes.subarray(from, from + size), window.end);
			window.end += size;
			this.#position += size;
			return header + size;
		}
		if (hasProperties) this.#setProperties(bytes[start + 5]!);
		if (control >= 0xa0) this.#reset();
		this.#startRange(bytes, from);
		this.#decodeChunk(window.end + size);
		if (this.#at !== from + packed || this.#code !== 0) this.#wrong();
		return header + packed;
	}

	#setProperties(byte: number): void {
		const literalBits = byte % 9;
		const literalPositionBits = Math.floor(byte / 9) % 5;
		if (byte >= 9 * 5 * 5 || literalBits + literalPositionBits > 4) this.#wrong();
		this.#properties = { literalBits, literalPositionBits, positionBits: Math.floor(byte / 45) };
		this.#needsProperties = false;
	}

	#reset(): void {
		this.#probabilities = newProbabilities(this.#properties);
		this.#state = 0;
		this.#repeats = [0, 0, 0, 0];
	}

	#startRange(bytes: Uint8Array, start: number): void {
		if (bytes[start] !== 0) this.#wrong();
		this.#bytes = bytes;
		this.#code = (bytes[start + 1]! << 24) | (bytes[start + 2]! << 16) | (bytes[start + 3]! << 8) | bytes[start + 4]!;
		this.#range = -1;
		this.#at = start + 5;
	}

	/** Reads a bit whose probability is at a place in the table. */
	#bit(index: number): number {
		const probabilities = this.#probabilities;
		const probability = probabilities[index]!;
		let range = this.#range;
		const bound = Math.imul(range >>> PROBABILITY_BITS, probability);
		let bit = 0;
		if ((this.#code ^ SIGN) < (bound ^ SIGN)) {
			range = bound;
			probabilities[index] = probability + ((PROBABILITY_ONE - probability) >> PROBABILITY_SHIFT);
		} else {
			range = (range - bound) | 0;
			this.#code = (this.#code - bound) | 0;
			probabilities[index] = probability - (probability >> PROBABILITY_SHIFT);
			bit = 1;
		}
		if (range >>> 24 === 0) {
			range <<= 8;
			this.#code = (this.#code << 8) | this.#bytes[this.#at++]!;
		}
		this.#range = range;
		return bit;
	}

	/** Bits that are all as likely as not. */
	#directBits(count: number): number {
		let value = 0;
		for (let i = 0; i < count; i++) {
			const range = this.#range >>> 1;
			const isOne = (this.#code ^ SIGN) >= (range ^ SIGN);
			if (isOne) this.#code = (this.#code - range) | 0;
			value = 2 * value + (isOne ? 1 : 0);
			this.#range = range;
			if (range >>> 24 === 0) {
				this.#range = range << 8;
				this.#code = (this.#code << 8) | this.#bytes[this.#at++]!;
			}
		}
		return value;
	}

	/** A number whose highest bit comes first. Each bit has its own probability for all that came before it. */
	#tree(start: number, bits: number): number {
		let node = 1;
		for (let i = 0; i < bits; i++) node = 2 * node + this.#bit(start + node);
		return node - (1 << bits);
	}

	/** A number whose lowest bit comes first. */
	#reverseTree(start: number, bits: number): number {
		let node = 1;
		let value = 0;
		for (let i = 0; i < bits; i++) {
			const bit = this.#bit(start + node);
			node = 2 * node + bit;
			value |= bit << i;
		}
		return value;
	}

	#length(start: number, positionState: number): number {
		if (this.#bit(start) === 0) return 2 + this.#tree(start + LENGTH_LOW + 8 * positionState, 3);
		if (this.#bit(start + 1) === 0) return 10 + this.#tree(start + LENGTH_MIDDLE + 8 * positionState, 3);
		return 18 + this.#tree(start + LENGTH_HIGH, 8);
	}

	/** The distance of a match, less 1. */
	#distance(length: number): number {
		const slot = this.#tree(DISTANCE_SLOT + 64 * Math.min(length - 2, 3), 6);
		if (slot < 4) return slot;
		const bits = (slot >> 1) - 1;
		const first = 2 + (slot & 1);
		if (slot < 14) return (first << bits) + this.#reverseTree(DISTANCE_SPECIAL + (first << bits) - slot, bits);
		return first * 2 ** bits + this.#directBits(bits - 4) * 16 + this.#reverseTree(DISTANCE_ALIGN, 4);
	}

	/** Writes the bytes of a chunk, up to `target`. */
	#decodeChunk(target: number): void {
		const window = this.#window;
		const { bytes: out, floor } = window;
		const { literalBits, literalPositionBits, positionBits } = this.#properties;
		const positionMask = (1 << positionBits) - 1;
		const literalMask = (1 << literalPositionBits) - 1;
		// So that the position in the output says the position in the dictionary.
		const shift = this.#position - window.end;
		const repeats = this.#repeats;
		let state = this.#state;
		let at = window.end;
		this.#position += target - at;
		while (at < target) {
			const position = at + shift;
			const positionState = position & positionMask;
			if (this.#bit(IS_MATCH + POSITION_STATES * state + positionState) === 0) {
				const before = at > floor ? out[at - 1]! : 0;
				const kind = ((position & literalMask) << literalBits) + (before >> (8 - literalBits));
				const start = LITERAL + LITERAL_SIZE * kind;
				let symbol = 1;
				if (state >= AFTER_MATCH) {
					if (repeats[0]! >= at - floor) this.#wrong();
					// Behind a match the byte that the match would have had says what is likely.
					let expected = out[at - repeats[0]! - 1]!;
					while (symbol < 0x100) {
						const expectedBit = (expected >> 7) & 1;
						expected <<= 1;
						const bit = this.#bit(start + ((1 + expectedBit) << 8) + symbol);
						symbol = 2 * symbol + bit;
						if (bit !== expectedBit) break;
					}
				}
				while (symbol < 0x100) symbol = 2 * symbol + this.#bit(start + symbol);
				out[at++] = symbol;
				state = afterLiteral(state);
				continue;
			}
			let length: number;
			if (this.#bit(IS_REPEAT + state) === 0) {
				length = this.#length(MATCH_LENGTH, positionState);
				repeats.pop();
				repeats.unshift(this.#distance(length));
				state = afterMatch(state);
			} else {
				if (this.#bit(IS_REPEAT_0 + state) === 0) {
					if (this.#bit(IS_LONG_REPEAT + POSITION_STATES * state + positionState) === 0) {
						if (repeats[0]! >= at - floor) this.#wrong();
						out[at] = out[at - repeats[0]! - 1]!;
						at++;
						state = afterShortRepeat(state);
						continue;
					}
				} else {
					const which = this.#bit(IS_REPEAT_1 + state) === 0 ? 1 : 2 + this.#bit(IS_REPEAT_2 + state);
					const distance = repeats[which]!;
					for (let i = which; i > 0; i--) repeats[i] = repeats[i - 1]!;
					repeats[0] = distance;
				}
				length = this.#length(REPEAT_LENGTH, positionState);
				state = afterRepeat(state);
			}
			const distance = repeats[0]! + 1;
			if (distance > at - floor || distance > this.#dictionarySize || length > target - at) this.#wrong();
			const end = at + length;
			for (; at < end; at++) out[at] = out[at - distance]!;
		}
		this.#state = state;
		window.end = at;
	}
}
