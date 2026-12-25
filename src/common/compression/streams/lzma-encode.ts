/** Compression to LZMA2, the inside of xz. */
import { CompressorInput, MatchFinder } from "./match-finder.ts";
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

const LONGEST = 273;
/** Each chunk holds that much of the text at most, so its size always fits into 16 bits. */
const CHUNK = 1 << 16;
export const DICTIONARY_BITS = 20;

const properties: LzmaProperties = { literalBits: 3, literalPositionBits: 0, positionBits: 2 };
const PROPERTIES_BYTE = (properties.positionBits * 5 + properties.literalPositionBits) * 9 + properties.literalBits;

/** Short matches from far away take more bytes than their literals. */
const isWorthIt = (length: number, distance: number): boolean =>
	length > 4 || (length === 4 && distance < 1 << 16) || (length === 3 && distance < 1 << 11);

/** For each level: how many places are tried for each match. */
const attemptsOfLevel = [2, 4, 8, 16, 24, 32, 48, 64, 128, 256];

/** Writes bits with their probabilities. The output for one chunk is always shorter than the array. */
class RangeEncoder {
	readonly bytes = new Uint8Array(CHUNK * 2);
	size = 0;
	#low = 0;
	#range = -1;
	/** The last byte waits, because a carry may still change it; behind it there may be some that are all 255. */
	#waiting = 0;
	#waitingSize = 1;

	start(): void {
		this.size = 0;
		this.#low = 0;
		this.#range = -1;
		this.#waiting = 0;
		this.#waitingSize = 1;
	}

	#shift(): void {
		const low = this.#low;
		if (low < 0xff000000 || low >= 2 ** 32) {
			const carry = low >= 2 ** 32 ? 1 : 0;
			let byte = this.#waiting;
			for (; this.#waitingSize > 0; this.#waitingSize--) {
				this.bytes[this.size++] = byte + carry;
				byte = 255;
			}
			this.#waiting = (low >>> 24) & 255;
		}
		this.#waitingSize++;
		this.#low = (low & 0xffffff) * 256;
	}

	#narrow(range: number): void {
		if (range >>> 24 === 0) {
			this.#range = range << 8;
			this.#shift();
		} else this.#range = range;
	}

	bit(probabilities: Uint16Array, index: number, bit: number): void {
		const probability = probabilities[index]!;
		const bound = Math.imul(this.#range >>> PROBABILITY_BITS, probability);
		if (bit === 0) {
			probabilities[index] = probability + ((PROBABILITY_ONE - probability) >> PROBABILITY_SHIFT);
			this.#narrow(bound);
		} else {
			probabilities[index] = probability - (probability >> PROBABILITY_SHIFT);
			this.#low += bound >>> 0;
			this.#narrow((this.#range - bound) | 0);
		}
	}

	directBits(value: number, count: number): void {
		for (let i = count - 1; i >= 0; i--) {
			const range = this.#range >>> 1;
			if ((value >>> i) & 1) this.#low += range;
			this.#narrow(range);
		}
	}

	finish(): void {
		for (let i = 0; i < 5; i++) this.#shift();
	}
}

export class Lzma2Encoder {
	readonly #input: CompressorInput;
	readonly #finder: MatchFinder;
	readonly #coder = new RangeEncoder();
	#probabilities = newProbabilities(properties);
	#state = 0;
	/** The last distances, less 1. */
	#repeats = [0, 0, 0, 0];
	/** Bytes before the first one that is in the input. */
	#dropped = 0;
	#isFirst = true;
	#needsReset = true;
	#needsProperties = true;

	constructor(level: number) {
		this.#finder = new MatchFinder(1 << DICTIONARY_BITS, attemptsOfLevel[Math.min(Math.max(level, 0), 9)]!, LONGEST);
		this.#input = new CompressorInput(1 << DICTIONARY_BITS, CHUNK, this.#finder);
	}

	/** Takes a part of the text and gives the chunks that are full. */
	push(bytes: Uint8Array): Uint8Array[] {
		const input = this.#input;
		const chunks: Uint8Array[] = [];
		for (let at = 0; at < bytes.length; ) {
			const { start } = input;
			at += input.fill(bytes, at, CHUNK);
			this.#dropped += start - input.start;
			if (input.end - input.start === CHUNK) chunks.push(this.#writeChunk());
		}
		return chunks;
	}

	/** Gives the last chunks and the mark of the end. */
	finish(): Uint8Array[] {
		const hasRest = this.#input.end > this.#input.start;
		return [...(hasRest ? [this.#writeChunk()] : []), Uint8Array.of(0)];
	}

	#writeChunk(): Uint8Array {
		const input = this.#input;
		const coder = this.#coder;
		const { bytes, start, end } = input;
		const size = end - start;
		if (this.#needsReset) {
			this.#probabilities = newProbabilities(properties);
			this.#state = 0;
			this.#repeats = [0, 0, 0, 0];
		}
		coder.start();
		this.#encode();
		coder.finish();
		input.start = end;
		const isFirst = this.#isFirst;
		this.#isFirst = false;
		if (coder.size >= size) {
			// The text does not get shorter, so it stays as it is. The model has seen it already and has to start again.
			this.#needsReset = true;
			const chunk = new Uint8Array(3 + size);
			chunk.set([isFirst ? 1 : 2, (size - 1) >> 8, size - 1]);
			chunk.set(bytes.subarray(start, end), 3);
			return chunk;
		}
		const reset = isFirst ? 3 : this.#needsProperties ? 2 : this.#needsReset ? 1 : 0;
		const header = [0x80 | (reset << 5), (size - 1) >> 8, size - 1, (coder.size - 1) >> 8, coder.size - 1];
		if (reset >= 2) header.push(PROPERTIES_BYTE);
		this.#needsReset = false;
		this.#needsProperties = false;
		const chunk = new Uint8Array(header.length + coder.size);
		chunk.set(header);
		chunk.set(coder.bytes.subarray(0, coder.size), header.length);
		return chunk;
	}

	/** Encodes the waiting text, always with the longest match at each place. */
	#encode(): void {
		const { view, start, end } = this.#input;
		const finder = this.#finder;
		const repeats = this.#repeats;
		for (let at = start; at < end; ) {
			const length = finder.find(view, at, end);
			let repeatLength = 0;
			let which = 0;
			for (let i = 0; i < 4; i++) {
				const same = this.#lengthOfRepeat(at, repeats[i]! + 1, end);
				if (same > repeatLength) {
					repeatLength = same;
					which = i;
				}
			}
			let used: number;
			if (repeatLength >= 2 && repeatLength + 1 >= length) {
				this.#writeRepeat(which, repeatLength, at);
				used = repeatLength;
			} else if (length > 0 && isWorthIt(length, finder.distance)) {
				this.#writeMatch(finder.distance - 1, length, at);
				used = length;
			} else {
				this.#writeLiteral(at);
				used = 1;
			}
			for (let i = 1; i < used; i++) finder.enter(view, at + i);
			at += used;
		}
	}

	#lengthOfRepeat(at: number, distance: number, end: number): number {
		const { bytes } = this.#input;
		if (distance > at + this.#dropped || distance > at) return 0;
		const longest = Math.min(LONGEST, end - at);
		let length = 0;
		while (length < longest && bytes[at + length] === bytes[at + length - distance]) length++;
		return length;
	}

	#positionState(at: number): number {
		return (at + this.#dropped) & ((1 << properties.positionBits) - 1);
	}

	#bit(index: number, bit: number): void {
		this.#coder.bit(this.#probabilities, index, bit);
	}

	#tree(start: number, bits: number, value: number): void {
		let node = 1;
		for (let i = bits - 1; i >= 0; i--) {
			const bit = (value >>> i) & 1;
			this.#bit(start + node, bit);
			node = 2 * node + bit;
		}
	}

	#reverseTree(start: number, bits: number, value: number): void {
		let node = 1;
		for (let i = 0; i < bits; i++) {
			const bit = (value >>> i) & 1;
			this.#bit(start + node, bit);
			node = 2 * node + bit;
		}
	}

	#writeLiteral(at: number): void {
		const { bytes } = this.#input;
		const state = this.#state;
		const byte = bytes[at]!;
		const isMatch = IS_MATCH + POSITION_STATES * state + this.#positionState(at);
		const hasExpected = this.#repeats[0]! < at;
		const expected = hasExpected ? bytes[at - this.#repeats[0]! - 1]! : 0;
		if (state >= AFTER_MATCH && byte === expected) {
			// A repeat of a single byte is shorter than a literal.
			this.#bit(isMatch, 1);
			this.#bit(IS_REPEAT + state, 1);
			this.#bit(IS_REPEAT_0 + state, 0);
			this.#bit(IS_LONG_REPEAT + POSITION_STATES * state + this.#positionState(at), 0);
			this.#state = afterShortRepeat(state);
			return;
		}
		this.#bit(isMatch, 0);
		const before = at > 0 ? bytes[at - 1]! : 0;
		const start = LITERAL + LITERAL_SIZE * (before >> (8 - properties.literalBits));
		let isSame = state >= AFTER_MATCH;
		let symbol = 1;
		for (let i = 7; i >= 0; i--) {
			const bit = (byte >> i) & 1;
			const expectedBit = (expected >> i) & 1;
			this.#bit(start + (isSame ? (1 + expectedBit) << 8 : 0) + symbol, bit);
			symbol = 2 * symbol + bit;
			isSame &&= bit === expectedBit;
		}
		this.#state = afterLiteral(state);
	}

	#writeLength(start: number, length: number, positionState: number): void {
		this.#bit(start, length < 10 ? 0 : 1);
		if (length < 10) {
			this.#tree(start + LENGTH_LOW + 8 * positionState, 3, length - 2);
			return;
		}
		this.#bit(start + 1, length < 18 ? 0 : 1);
		if (length < 18) this.#tree(start + LENGTH_MIDDLE + 8 * positionState, 3, length - 10);
		else this.#tree(start + LENGTH_HIGH, 8, length - 18);
	}

	#writeMatch(distance: number, length: number, at: number): void {
		const state = this.#state;
		const positionState = this.#positionState(at);
		this.#bit(IS_MATCH + POSITION_STATES * state + positionState, 1);
		this.#bit(IS_REPEAT + state, 0);
		this.#writeLength(MATCH_LENGTH, length, positionState);
		const slots = DISTANCE_SLOT + 64 * Math.min(length - 2, 3);
		const top = 31 - Math.clz32(distance);
		const slot = distance < 4 ? distance : 2 * top + ((distance >>> (top - 1)) & 1);
		this.#tree(slots, 6, slot);
		if (slot >= 4) {
			const bits = top - 1;
			const first = (2 + (slot & 1)) << bits;
			if (slot < 14) this.#reverseTree(DISTANCE_SPECIAL + first - slot, bits, distance - first);
			else {
				this.#coder.directBits((distance - first) >>> 4, bits - 4);
				this.#reverseTree(DISTANCE_ALIGN, 4, distance & 15);
			}
		}
		this.#repeats.pop();
		this.#repeats.unshift(distance);
		this.#state = afterMatch(state);
	}

	#writeRepeat(which: number, length: number, at: number): void {
		const state = this.#state;
		const repeats = this.#repeats;
		const positionState = this.#positionState(at);
		this.#bit(IS_MATCH + POSITION_STATES * state + positionState, 1);
		this.#bit(IS_REPEAT + state, 1);
		this.#bit(IS_REPEAT_0 + state, which === 0 ? 0 : 1);
		if (which === 0) this.#bit(IS_LONG_REPEAT + POSITION_STATES * state + positionState, 1);
		else {
			this.#bit(IS_REPEAT_1 + state, which === 1 ? 0 : 1);
			if (which > 1) this.#bit(IS_REPEAT_2 + state, which - 2);
			const [distance] = repeats.splice(which, 1);
			repeats.unshift(distance!);
		}
		this.#writeLength(REPEAT_LENGTH, length, positionState);
		this.#state = afterRepeat(state);
	}
}
