import { parseError } from "./blocks.ts";

/** Decoders of the runs in which ORC files hold numbers. They read streams that are unpacked and have some bytes behind their end. */

const endOfBytes = () => parseError("bad read in nextBuffer");

/** Reads bytes: runs of equal ones, or ones that follow one another. */
export function readByteRuns(stream: Uint8Array, count: number): Uint8Array {
	const out = new Uint8Array(count);
	const end = stream.length;
	let p = 0;
	for (let at = 0; at < count; ) {
		if (p + 1 >= end) throw endOfBytes();
		const head = stream[p++]!;
		if (head < 128) {
			const stop = Math.min(count, at + head + 3);
			out.fill(stream[p++]!, at, stop);
			at = stop;
		} else {
			const size = Math.min(count - at, 256 - head);
			if (p + size > end) throw endOfBytes();
			out.set(stream.subarray(p, p + size), at);
			p += size;
			at += size;
		}
	}
	return out;
}

/** Reads bits, of which the highest one of each byte comes first, as bytes that are 0 or 1. */
export function readBits(stream: Uint8Array, count: number): Uint8Array {
	const bytes = readByteRuns(stream, Math.ceil(count / 8));
	const out = new Uint8Array(count);
	const whole = count >> 3;
	for (let i = 0, at = 0; i < whole; i++, at += 8) {
		const byte = bytes[i]!;
		if (byte === 0) continue;
		out[at] = byte >> 7;
		out[at + 1] = (byte >> 6) & 1;
		out[at + 2] = (byte >> 5) & 1;
		out[at + 3] = (byte >> 4) & 1;
		out[at + 4] = (byte >> 3) & 1;
		out[at + 5] = (byte >> 2) & 1;
		out[at + 6] = (byte >> 1) & 1;
		out[at + 7] = byte & 1;
	}
	for (let i = whole * 8; i < count; i++) out[i] = (bytes[i >> 3]! >> (7 - (i & 7))) & 1;
	return out;
}

/** The longest run of all kinds. */
const LONGEST_RUN = 512;

/** Widths of numbers by their code in version 2. */
export const widthOfCode: readonly number[] = [...Array.from({ length: 24 }, (_, i) => i + 1), 26, 28, 30, 32, 40, 48, 56, 64];

/** The smallest width with a code that has room for so many bits. */
export const closestWidth = (bits: number): number => (bits === 0 ? 1 : widthOfCode.find((width) => width >= bits)!);

/** Reads runs of integers of 64 bits. */
export abstract class IntegerDecoder {
	protected readonly stream: Uint8Array;
	protected readonly view: DataView;
	protected readonly isSigned: boolean;
	protected position = 0;
	/** The values of the current run: their lower words, */
	readonly low = new Int32Array(LONGEST_RUN);
	/** and their upper ones, which are there only if the run {@link isWide}. Else, these are the signs of the lower ones, or 0 without signs. */
	readonly high = new Int32Array(LONGEST_RUN);
	isWide = false;

	constructor(stream: Uint8Array, isSigned: boolean) {
		this.stream = stream;
		this.view = new DataView(stream.buffer, stream.byteOffset, stream.buffer.byteLength - stream.byteOffset);
		this.isSigned = isSigned;
	}

	/** Decodes the next run and gives its length. */
	abstract next(): number;

	/** Reads values of which only the lower word is of interest to their places; the places where `nulls` is 1 have none. */
	readWords(count: number, nulls?: Uint8Array): Int32Array {
		const out = new Int32Array(count);
		const { low } = this;
		let left = nulls ? countValues(nulls) : count;
		for (let at = 0; left > 0; ) {
			const size = Math.min(this.next(), left);
			left -= size;
			if (nulls) {
				for (let i = 0; i < size; at++) if (nulls[at] === 0) out[at] = low[i++]!;
			} else {
				if (size > 64) out.set(low.subarray(0, size), at);
				else for (let i = 0; i < size; i++) out[at + i] = low[i]!;
				at += size;
			}
		}
		return out;
	}

	/** Reads whole values, as pairs of words. */
	readPairs(count: number, nulls?: Uint8Array): Int32Array {
		const out = new Int32Array(count * 2);
		const { low, high, isSigned } = this;
		let left = nulls ? countValues(nulls) : count;
		for (let at = 0; left > 0; ) {
			const size = Math.min(this.next(), left);
			left -= size;
			if (!this.isWide) for (let i = 0; i < size; i++) high[i] = isSigned ? low[i]! >> 31 : 0;
			if (nulls) {
				for (let i = 0; i < size; at += 2) {
					if (nulls[at >> 1] === 1) continue;
					out[at] = low[i]!;
					out[at + 1] = high[i++]!;
				}
			} else {
				for (let i = 0; i < size; i++, at += 2) {
					out[at] = low[i]!;
					out[at + 1] = high[i]!;
				}
			}
		}
		return out;
	}

	protected abstract readonly endError: string;

	protected byte(): number {
		if (this.position >= this.stream.length) throw parseError(this.endError);
		return this.stream[this.position++]!;
	}

	/** What the last {@link varInt} was. */
	protected varLow = 0;
	protected varHigh = 0;

	/** Reads a number of 7 bits per byte. */
	protected varInt(isSigned: boolean): void {
		let byte = this.byte();
		let low = byte & 127;
		let high = 0;
		for (let shift = 7; byte >= 128; shift += 7) {
			byte = this.byte();
			const bits = byte & 127;
			if (shift < 28) low |= bits << shift;
			else if (shift === 28) {
				low |= bits << 28;
				high = bits >> 4;
			} else if (shift < 64) high |= bits << (shift - 32);
		}
		if (isSigned) {
			const sign = -(low & 1);
			this.varLow = ((low >>> 1) | (high << 31)) ^ sign;
			this.varHigh = (high >>> 1) ^ sign;
		} else {
			this.varLow = low;
			this.varHigh = high;
		}
	}
}

function countValues(nulls: Uint8Array): number {
	let count = nulls.length;
	for (let i = 0; i < nulls.length; i++) count -= nulls[i]!;
	return count;
}

/** Runs of version 1: numbers with a fixed distance, or ones that follow one another. */
class FirstDecoder extends IntegerDecoder {
	protected readonly endError = "bad read in readByte";

	next(): number {
		const { low, high, isSigned } = this;
		this.isWide = true;
		const head = this.byte();
		if (head >= 128) {
			const size = 256 - head;
			for (let i = 0; i < size; i++) {
				this.varInt(isSigned);
				low[i] = this.varLow;
				high[i] = this.varHigh;
			}
			return size;
		}
		const size = head + 3;
		const step = (this.byte() << 24) >> 24;
		this.varInt(isSigned);
		addSteps(low, high, size, this.varLow, this.varHigh, step, step >> 31);
		return size;
	}
}

/** Fills a run with numbers of a fixed distance. */
function addSteps(
	low: Int32Array,
	high: Int32Array,
	size: number,
	lowStart: number,
	highStart: number,
	step: number,
	stepHigh: number,
): void {
	let lowAt = lowStart;
	let highAt = highStart;
	for (let i = 0; i < size; i++) {
		low[i] = lowAt;
		high[i] = highAt;
		const sum = (lowAt + step) | 0;
		highAt = (highAt + stepHigh + (sum >>> 0 < step >>> 0 ? 1 : 0)) | 0;
		lowAt = sum;
	}
}

/** Runs of version 2: short repeats, packed numbers, packed ones with a few larger ones, and distances. */
class SecondDecoder extends IntegerDecoder {
	protected readonly endError = "bad read in RleDecoderV2::readByte";

	next(): number {
		const head = this.byte();
		switch (head >> 6) {
			case 0:
				return this.#repeat(head);
			case 1:
				return this.#direct(head);
			case 2:
				return this.#patched(head);
			default:
				return this.#delta(head);
		}
	}

	#length(head: number): number {
		return ((head & 1) << 8) + this.byte() + 1;
	}

	/** A number of whole bytes, the highest one first. */
	#bytes(count: number): void {
		let low = 0;
		let high = 0;
		for (let i = 0; i < count; i++) {
			high = (high << 8) | (low >>> 24);
			low = (low << 8) | this.byte();
		}
		this.varLow = low;
		this.varHigh = high;
	}

	#repeat(head: number): number {
		const size = (head & 7) + 3;
		this.#bytes(((head >> 3) & 7) + 1);
		let { varLow: low, varHigh: high } = this;
		if (this.isSigned) {
			const sign = -(low & 1);
			low = ((low >>> 1) | (high << 31)) ^ sign;
			high = (high >>> 1) ^ sign;
		}
		this.low.fill(low, 0, size);
		this.high.fill(high, 0, size);
		this.isWide = true;
		return size;
	}

	#direct(head: number): number {
		const width = widthOfCode[(head >> 1) & 31]!;
		const size = this.#length(head);
		const { low, high } = this;
		this.#unpack(width, 0, size);
		if (this.isSigned) {
			if (this.isWide) {
				for (let i = 0; i < size; i++) {
					const word = low[i]!;
					const upper = high[i]!;
					const sign = -(word & 1);
					low[i] = ((word >>> 1) | (upper << 31)) ^ sign;
					high[i] = (upper >>> 1) ^ sign;
				}
			} else {
				for (let i = 0; i < size; i++) {
					const word = low[i]!;
					low[i] = (word >>> 1) ^ -(word & 1);
				}
			}
		}
		return size;
	}

	#delta(head: number): number {
		const code = (head >> 1) & 31;
		const size = this.#length(head);
		const { low, high, isSigned } = this;
		this.varInt(isSigned);
		const { varLow: first, varHigh: firstHigh } = this;
		this.varInt(true);
		const { varLow: step, varHigh: stepHigh } = this;
		if (code === 0) {
			this.isWide = true;
			addSteps(low, high, size, first, firstHigh, step, stepHigh);
			return size;
		}
		if (size < 2) throw parseError(`Illegal run length for delta encoding: ${size}`);
		const width = widthOfCode[code]!;
		this.#unpack(width, 2, size - 2);
		const isFalling = stepHigh < 0;
		// The numbers cannot leave the range of a word if the start is small and the distances are, too.
		if (width <= 20 && firstHigh === first >> 31 && stepHigh === step >> 31 && Math.abs(first) + Math.abs(step) < 1 << 30) {
			let value = first + step;
			low[0] = first;
			low[1] = value;
			// Without signs, there is no number below 0 unless the file is wrong.
			this.isWide = false;
			if (isFalling) for (let i = 2; i < size; i++) low[i] = value -= low[i]!;
			else for (let i = 2; i < size; i++) low[i] = value += low[i]!;
			return size;
		}
		if (!this.isWide) high.fill(0, 2, size);
		this.isWide = true;
		let lowAt = (first + step) | 0;
		let highAt = (firstHigh + stepHigh + (lowAt >>> 0 < first >>> 0 ? 1 : 0)) | 0;
		low[0] = first;
		high[0] = firstHigh;
		low[1] = lowAt;
		high[1] = highAt;
		for (let i = 2; i < size; i++) {
			const word = low[i]!;
			if (isFalling) {
				const borrow = lowAt >>> 0 < word >>> 0 ? 1 : 0;
				lowAt = (lowAt - word) | 0;
				highAt = (highAt - high[i]! - borrow) | 0;
			} else {
				lowAt = (lowAt + word) | 0;
				highAt = (highAt + high[i]! + (lowAt >>> 0 < word >>> 0 ? 1 : 0)) | 0;
			}
			low[i] = lowAt;
			high[i] = highAt;
		}
		return size;
	}

	#patched(head: number): number {
		const width = widthOfCode[(head >> 1) & 31]!;
		const size = this.#length(head);
		const third = this.byte();
		const fourth = this.byte();
		const baseBytes = (third >> 5) + 1;
		const patchWidth = widthOfCode[third & 31]!;
		const gapWidth = (fourth >> 5) + 1;
		const patches = fourth & 31;
		if (patches === 0) throw parseError("Corrupt PATCHED_BASE encoded data (pl==0)!");
		this.#bytes(baseBytes);
		const base = this.#base(baseBytes);
		const { low, high } = this;
		this.#unpack(width, 0, size);
		if (!this.isWide) high.fill(0, 0, size);
		this.isWide = true;
		if (patchWidth + gapWidth > 64) throw parseError("Corrupt PATCHED_BASE encoded data (patchBitSize + pgw > 64)!");
		// The patches are a few entries of a gap and the bits that are missing above the packed ones.
		const patchLow = low.slice(0, size);
		const patchHigh = high.slice(0, size);
		this.#unpack(closestWidth(patchWidth + gapWidth), 0, patches);
		const entries: bigint[] = [];
		for (let i = 0; i < patches; i++) {
			entries.push(((this.isWide ? BigInt(high[i]! >>> 0) : 0n) << 32n) | BigInt(low[i]! >>> 0));
		}
		this.isWide = true;
		low.set(patchLow);
		high.set(patchHigh);
		let place = 0;
		for (const entry of entries) {
			const patch = entry & ((1n << BigInt(patchWidth)) - 1n);
			place += Number(entry >> BigInt(patchWidth));
			// A gap that is too long for its bits goes on in the next entry.
			if (patch === 0n || place >= size) continue;
			const bits = patch << BigInt(width);
			low[place]! |= Number(BigInt.asIntN(32, bits));
			high[place]! |= Number(BigInt.asIntN(32, bits >> 32n));
		}
		const baseLow = Number(BigInt.asIntN(32, base));
		const baseHigh = Number(BigInt.asIntN(32, base >> 32n));
		for (let i = 0; i < size; i++) {
			const sum = (low[i]! + baseLow) | 0;
			high[i] = (high[i]! + baseHigh + (sum >>> 0 < baseLow >>> 0 ? 1 : 0)) | 0;
			low[i] = sum;
		}
		return size;
	}

	/** The smallest number of a run, whose highest bit is its sign. */
	#base(bytes: number): bigint {
		const value = (BigInt(this.varHigh >>> 0) << 32n) | BigInt(this.varLow >>> 0);
		const sign = 1n << BigInt(bytes * 8 - 1);
		return (value & sign) === 0n ? value : -(value ^ sign);
	}

	/** Unpacks numbers of `width` bits to the current run and says whether they are wide. */
	#unpack(width: number, at: number, count: number): void {
		const { low, high, view } = this;
		let p = this.position;
		this.position += Math.ceil((width * count) / 8);
		if (this.position > this.stream.length) throw parseError(this.endError);
		this.isWide = width > 32;
		const end = at + count;
		if (width > 32) {
			const upper = (width - 32) >> 3;
			for (let i = at; i < end; i++, p += upper + 4) {
				let word = 0;
				for (let k = 0; k < upper; k++) word = (word << 8) | view.getUint8(p + k);
				high[i] = word;
				low[i] = view.getInt32(p + upper);
			}
		} else if (width === 32) for (let i = at; i < end; i++, p += 4) low[i] = view.getInt32(p);
		else if (width === 24) for (let i = at; i < end; i++, p += 3) low[i] = (view.getUint16(p) << 8) | view.getUint8(p + 2);
		else if (width === 16) for (let i = at; i < end; i++, p += 2) low[i] = view.getUint16(p);
		else if (width === 8) for (let i = at; i < end; i++) low[i] = view.getUint8(p++);
		else {
			const rest = 32 - width;
			for (let i = at, bit = 0; i < end; i++, bit += width) {
				const from = p + (bit >>> 3);
				const shift = bit & 7;
				let word = view.getInt32(from) << shift;
				// Numbers of 30 bits can reach into a fifth byte.
				if (shift > rest) word |= view.getUint8(from + 4) >> (8 - shift);
				low[i] = word >>> rest;
			}
		}
	}
}

export function integerDecoder(stream: Uint8Array, version: 1 | 2, isSigned: boolean): IntegerDecoder {
	return version === 1 ? new FirstDecoder(stream, isSigned) : new SecondDecoder(stream, isSigned);
}
