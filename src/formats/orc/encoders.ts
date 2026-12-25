import type { ByteWriter } from "../../common/bytes.ts";
import type { OutStream } from "./out-stream.ts";
import { closestWidth, widthOfCode } from "./runs.ts";

/** Encoders of the runs in which ORC files hold numbers. They choose the same runs as the C++ library of ORC does. */

const LEAST_REPEAT = 3;

/** Writes bytes as runs of equal ones, or of ones that follow one another. */
export class ByteEncoder {
	protected readonly stream: OutStream;
	/** The run, behind the place for its head. */
	readonly #run = new Uint8Array(1 + 128);
	/** The bytes that wait, and how many of them at the end are equal. */
	#count = 0;
	#tail = 0;
	#repeats = false;

	constructor(stream: OutStream) {
		this.stream = stream;
	}

	get size(): number {
		return this.stream.size;
	}

	/** Adds the bytes of the rows that are not null. */
	addBytes(bytes: Uint8Array, start: number, end: number, nulls?: Uint8Array): void {
		if (nulls) {
			for (let i = start; i < end; i++) if (nulls[i] === 0) this.add(bytes[i]!);
		} else for (let i = start; i < end; i++) this.add(bytes[i]!);
	}

	add(value: number): void {
		const run = this.#run;
		if (this.#repeats) {
			if (value === run[1]) {
				if (++this.#count === 127 + LEAST_REPEAT) this.#write();
				return;
			}
			this.#write();
		}
		const count = this.#count;
		this.#tail = count > 0 && value === run[count] ? this.#tail + 1 : 1;
		if (this.#tail === LEAST_REPEAT) {
			this.#count = count - (LEAST_REPEAT - 1);
			this.#write();
			run[1] = value;
			this.#repeats = true;
			this.#count = LEAST_REPEAT;
			return;
		}
		run[count + 1] = value;
		if (++this.#count === 128) this.#write();
	}

	#write(): void {
		const count = this.#count;
		if (count > 0) {
			const run = this.#run;
			run[0] = this.#repeats ? count - LEAST_REPEAT : 256 - count;
			this.stream.write(run, 0, this.#repeats ? 2 : count + 1);
		}
		this.#repeats = false;
		this.#tail = 0;
		this.#count = 0;
	}

	addPosition(positions: number[]): void {
		this.stream.addPosition(positions);
		positions.push(this.#count);
	}

	flush(output: ByteWriter): number {
		this.#write();
		return this.stream.flush(output);
	}
}

/** Writes bits, eight in a byte, the first one highest. */
export class BitEncoder extends ByteEncoder {
	#byte = 0;
	#bits = 0;

	/** Adds a bit for each row that is not null: `ofZero` if its byte is 0, and the other one if not. */
	addBits(bytes: Uint8Array, start: number, end: number, nulls?: Uint8Array, ofZero: 0 | 1 = 0): void {
		let byte = this.#byte;
		let bits = this.#bits;
		for (let i = start; i < end; i++) {
			if (nulls?.[i] === 1) continue;
			byte = (byte << 1) | (bytes[i] === 0 ? ofZero : 1 - ofZero);
			if (++bits < 8) continue;
			this.add(byte);
			byte = 0;
			bits = 0;
		}
		this.#byte = byte;
		this.#bits = bits;
	}

	override addPosition(positions: number[]): void {
		super.addPosition(positions);
		positions.push(this.#bits);
	}

	override flush(output: ByteWriter): number {
		if (this.#bits > 0) this.add(this.#byte << (8 - this.#bits));
		this.#byte = 0;
		this.#bits = 0;
		return super.flush(output);
	}
}

const MOST_VALUES = 512;
const LONGEST_SHORT_REPEAT = 10;
const codes = widthOfCode.length;

/** By the bits of a number: the closest width that has a code, that code, and the closest width that is a divisor or multiple of 8. */
const closest = Uint8Array.from({ length: 65 }, (_, bits) => closestWidth(bits));
const codeOf = Uint8Array.from({ length: 65 }, (_, bits) => widthOfCode.indexOf(closest[bits]!));
const aligned = Uint8Array.from({ length: 65 }, (_, bits) => (bits <= 2 ? Math.max(1, bits) : bits <= 4 ? 4 : Math.ceil(bits / 8) * 8));

const bitsOf = (low: number, high: number): number => (high === 0 ? 32 - Math.clz32(low) : 64 - Math.clz32(high));

// What is worked out for one run at a time, whichever encoder it is of.

/** Values for the packed part of the run: with the sign in the lowest bit, or distances. */
const packedLow = new Int32Array(MOST_VALUES);
const packedHigh = new Int32Array(MOST_VALUES);
/** Values reduced by the smallest one. */
const reducedLow = new Int32Array(MOST_VALUES);
const reducedHigh = new Int32Array(MOST_VALUES);
/** Gaps and patches. */
const patchLow = new Int32Array(64);
const patchHigh = new Int32Array(64);
/** How many values need which width. */
const histogram = new Int32Array(codes);
/** The bytes of the run. */
const run = new Uint8Array(2 * 8 * MOST_VALUES);

/** The width that has room for a part of the values that are in the histogram. */
function widthFor(count: number, part: number): number {
	let left = Math.trunc(count * (1 - part));
	for (let code = codes - 1; code >= 0; code--) {
		left -= histogram[code]!;
		if (left < 0) return widthOfCode[code]!;
	}
	return 0;
}

function countWidths(low: Int32Array, high: Int32Array, count: number): void {
	histogram.fill(0);
	for (let i = 0; i < count; i++) histogram[codeOf[bitsOf(low[i]!, high[i]!)]!]!++;
}

/** Writes integers of 64 bits, given as two words, in runs of version 2. */
export class IntegerEncoder {
	readonly #stream: OutStream;
	readonly #isSigned: boolean;
	/** The values that wait. */
	readonly #low = new Int32Array(MOST_VALUES);
	readonly #high = new Int32Array(MOST_VALUES);
	#count = 0;
	/** Whether the last two values are equal, how many at the end are, and how many values are no part of a repetition. */
	#isLevel = false;
	#fixed = 0;
	#variable = 0;
	/** Where the next byte of the run goes. */
	#at = 0;

	constructor(stream: OutStream, isSigned: boolean) {
		this.#stream = stream;
		this.#isSigned = isSigned;
	}

	get size(): number {
		return this.#stream.size;
	}

	/** Adds numbers of one word with or without a sign, leaving out the rows that are null. */
	addWords(words: Int32Array, start: number, end: number, nulls?: Uint8Array, hasSign = true): void {
		for (let i = start; i < end; i++) {
			if (nulls !== undefined && nulls[i] === 1) continue;
			const low = words[i]!;
			this.add(low, hasSign ? low >> 31 : 0);
		}
	}

	/** Adds numbers of two words, the lower one first. */
	addPairs(words: Int32Array, start: number, end: number, nulls?: Uint8Array): void {
		for (let i = start; i < end; i++) {
			if (nulls !== undefined && nulls[i] === 1) continue;
			this.add(words[2 * i]!, words[2 * i + 1]!);
		}
	}

	/** Adds the distances between the places from `start` to `end`. */
	addLengths(places: Uint32Array, start: number, end: number, nulls?: Uint8Array): void {
		for (let i = start; i < end; i++) {
			if (nulls !== undefined && nulls[i] === 1) continue;
			this.add((places[i + 1]! - places[i]!) | 0, 0);
		}
	}

	add(valueLow: number, valueHigh: number): void {
		const low = this.#low;
		const high = this.#high;
		const count = this.#count;
		if (count === 0) {
			this.#start(valueLow, valueHigh);
			return;
		}
		const isEqual = valueLow === low[count - 1] && valueHigh === high[count - 1];
		if (count === 1) {
			low[1] = valueLow;
			high[1] = valueHigh;
			this.#count = 2;
			this.#isLevel = isEqual;
			this.#fixed = isEqual ? 2 : 0;
			this.#variable = isEqual ? 0 : 2;
			return;
		}
		if (this.#isLevel && isEqual) {
			low[count] = valueLow;
			high[count] = valueHigh;
			this.#count = count + 1;
			if (this.#variable > 0) this.#fixed = 2;
			this.#fixed++;
			if (this.#fixed >= LEAST_REPEAT && this.#variable > 0) {
				// The repetition at the end becomes a run of its own.
				this.#count -= LEAST_REPEAT;
				this.#variable -= LEAST_REPEAT - 1;
				this.#writeBest();
				low.fill(valueLow, 0, LEAST_REPEAT);
				high.fill(valueHigh, 0, LEAST_REPEAT);
				this.#count = LEAST_REPEAT;
				this.#isLevel = true;
			}
			if (this.#fixed === MOST_VALUES) this.#writeFixed();
			return;
		}
		if (this.#fixed >= LEAST_REPEAT) {
			if (this.#fixed <= LONGEST_SHORT_REPEAT) this.#writeShort();
			else this.#writeFixed();
			this.#start(valueLow, valueHigh);
			return;
		}
		if (this.#fixed > 0 && !isEqual) {
			this.#variable = this.#fixed;
			this.#fixed = 0;
		}
		low[count] = valueLow;
		high[count] = valueHigh;
		this.#count = count + 1;
		this.#isLevel = isEqual;
		if (++this.#variable === MOST_VALUES) this.#writeBest();
	}

	#start(low: number, high: number): void {
		this.#low[0] = low;
		this.#high[0] = high;
		this.#count = 1;
		this.#fixed = 1;
		this.#variable = 1;
	}

	addPosition(positions: number[]): void {
		this.#stream.addPosition(positions);
		positions.push(this.#count);
	}

	flush(output: ByteWriter): number {
		if (this.#count > 0) {
			if (this.#variable !== 0) this.#writeBest();
			else if (this.#fixed < LEAST_REPEAT) {
				this.#variable = this.#fixed;
				this.#fixed = 0;
				this.#writeBest();
			} else if (this.#fixed <= LONGEST_SHORT_REPEAT) this.#writeShort();
			else this.#writeFixed();
		}
		return this.#stream.flush(output);
	}

	/** Passes the run on. */
	#finish(): void {
		this.#stream.write(run, 0, this.#at);
		this.#at = 0;
		this.#count = 0;
		this.#isLevel = false;
	}

	#byte(value: number): void {
		run[this.#at++] = value;
	}

	/** A head with the kind of the run, the code of a width and the number of values. */
	#head(kind: number, code: number, count: number): void {
		this.#byte((kind << 6) | (code << 1) | ((count - 1) >> 8));
		this.#byte((count - 1) & 255);
	}

	/** A number of 7 bits per byte. */
	#varInt(low: number, high: number): void {
		while (high !== 0 || low >>> 0 > 127) {
			this.#byte((low & 127) | 128);
			low = (low >>> 7) | (high << 25);
			high >>>= 7;
		}
		this.#byte(low);
	}

	#signedVarInt(low: number, high: number): void {
		const sign = high >> 31;
		this.#varInt((low << 1) ^ sign, ((high << 1) | (low >>> 31)) ^ sign);
	}

	/** The lower `count` bytes of a number, the highest one first. */
	#bytes(low: number, high: number, count: number): void {
		for (let i = count - 1; i >= 0; i--) this.#byte(i >= 4 ? high >>> (8 * (i - 4)) : low >>> (8 * i));
	}

	/** Packs numbers of `width` bits behind one another. */
	#pack(low: Int32Array, high: Int32Array, start: number, end: number, width: number): void {
		let at = this.#at;
		if (width >= 8 && width % 8 === 0) {
			for (let i = start; i < end; i++) {
				for (let shift = width - 40; shift >= 0; shift -= 8) run[at++] = high[i]! >>> shift;
				for (let shift = Math.min(width, 32) - 8; shift >= 0; shift -= 8) run[at++] = low[i]! >>> shift;
			}
			this.#at = at;
			return;
		}
		// All other widths have less than 32 bits.
		let word = 0;
		let left = 32;
		const mask = 2 ** width - 1;
		for (let i = start; i < end; i++) {
			const value = low[i]! & mask;
			if (width < left) {
				left -= width;
				word |= value << left;
				continue;
			}
			const rest = width - left;
			word |= value >>> rest;
			run[at++] = word >>> 24;
			run[at++] = word >>> 16;
			run[at++] = word >>> 8;
			run[at++] = word;
			left = 32 - rest;
			word = rest === 0 ? 0 : value << left;
		}
		for (let bits = 32 - left; bits > 0; bits -= 8) {
			run[at++] = word >>> 24;
			word <<= 8;
		}
		this.#at = at;
	}

	/** Up to ten equal values. */
	#writeShort(): void {
		let low = this.#low[0]!;
		let high = this.#high[0]!;
		if (this.#isSigned) {
			const sign = high >> 31;
			high = ((high << 1) | (low >>> 31)) ^ sign;
			low = (low << 1) ^ sign;
		}
		const bytes = Math.ceil(closest[bitsOf(low, high)]! / 8);
		this.#byte(((bytes - 1) << 3) | (this.#fixed - LEAST_REPEAT));
		this.#bytes(low, high, bytes);
		this.#fixed = 0;
		this.#finish();
	}

	/** Many equal values. */
	#writeFixed(): void {
		this.#writeDeltas(this.#fixed, 0, 0, 0);
		this.#fixed = 0;
	}

	/** The first value, the first distance, and the other distances with `width` bits; all are equal if that is 0. */
	#writeDeltas(count: number, stepLow: number, stepHigh: number, width: number): void {
		this.#head(3, width === 0 ? 0 : codeOf[width]!, count);
		if (this.#isSigned) this.#signedVarInt(this.#low[0]!, this.#high[0]!);
		else this.#varInt(this.#low[0]!, this.#high[0]!);
		this.#signedVarInt(stepLow, stepHigh);
		if (width > 0) this.#pack(packedLow, packedHigh, 2, count, width);
		this.#finish();
	}

	/** Writes the values that wait in the way that takes the fewest bytes. */
	#writeBest(): void {
		const count = this.#count;
		if (count === 0) return;
		if (count > LEAST_REPEAT) {
			const width = this.#findDeltas(count);
			if (width >= 0) {
				const low = this.#low;
				const high = this.#high;
				const step = (low[1]! - low[0]!) | 0;
				const stepHigh = (high[1]! - high[0]! - (low[1]! >>> 0 < low[0]! >>> 0 ? 1 : 0)) | 0;
				this.#variable = 0;
				this.#writeDeltas(count, step, stepHigh, width);
				return;
			}
		}
		this.#writePacked(count, count > LEAST_REPEAT && this.#isSafe);
		this.#variable = 0;
	}

	/** The smallest value of the run, and whether all differences have room in 64 bits. */
	#leastLow = 0;
	#leastHigh = 0;
	#isSafe = false;

	/** Finds the distances of the values and the bits that these need, or gives -1 if they are not worth it. */
	#findDeltas(count: number): number {
		const low = this.#low;
		const high = this.#high;
		let lastLow = low[0]!;
		let lastHigh = high[0]!;
		let leastLow = lastLow;
		let leastHigh = lastHigh;
		let mostLow = lastLow;
		let mostHigh = lastHigh;
		let firstLow = 0;
		let firstHigh = 0;
		let rises = true;
		let falls = true;
		let isFixed = true;
		let bitsLow = 0;
		let bitsHigh = 0;
		for (let i = 1; i < count; i++) {
			const valueLow = low[i]!;
			const valueHigh = high[i]!;
			let stepLow = (valueLow - lastLow) | 0;
			let stepHigh = (valueHigh - lastHigh - (valueLow >>> 0 < lastLow >>> 0 ? 1 : 0)) | 0;
			if (valueHigh > lastHigh || (valueHigh === lastHigh && valueLow >>> 0 > lastLow >>> 0)) {
				falls = false;
				if (valueHigh > mostHigh || (valueHigh === mostHigh && valueLow >>> 0 > mostLow >>> 0)) {
					mostLow = valueLow;
					mostHigh = valueHigh;
				}
			} else if (stepLow !== 0 || stepHigh !== 0) {
				rises = false;
				if (valueHigh < leastHigh || (valueHigh === leastHigh && valueLow >>> 0 < leastLow >>> 0)) {
					leastLow = valueLow;
					leastHigh = valueHigh;
				}
			}
			lastLow = valueLow;
			lastHigh = valueHigh;
			if (i === 1) {
				firstLow = stepLow;
				firstHigh = stepHigh;
				continue;
			}
			if (stepLow !== firstLow || stepHigh !== firstHigh) isFixed = false;
			if (stepHigh < 0) {
				stepLow = -stepLow | 0;
				stepHigh = stepLow === 0 ? -stepHigh | 0 : ~stepHigh;
			}
			packedLow[i] = stepLow;
			packedHigh[i] = stepHigh;
			bitsLow |= stepLow;
			bitsHigh |= stepHigh;
		}
		this.#leastLow = leastLow;
		this.#leastHigh = leastHigh;
		const rangeHigh = (mostHigh - leastHigh - (mostLow >>> 0 < leastLow >>> 0 ? 1 : 0)) | 0;
		this.#isSafe = (mostHigh ^ leastHigh) >= 0 || (mostHigh ^ rangeHigh) >= 0;
		if (!this.#isSafe) return -1;
		if (isFixed) return 0;
		if ((firstLow === 0 && firstHigh === 0) || (!rises && !falls)) return -1;
		return Math.max(2, aligned[bitsOf(bitsLow, bitsHigh)]!);
	}

	/** Writes the values with as many bits as the largest one needs, or with fewer ones and the largest ones apart. */
	#writePacked(count: number, triesPatches: boolean): void {
		let low = this.#low;
		let high = this.#high;
		if (this.#isSigned) {
			for (let i = 0; i < count; i++) {
				const word = low[i]!;
				const upper = high[i]!;
				const sign = upper >> 31;
				packedLow[i] = (word << 1) ^ sign;
				packedHigh[i] = ((upper << 1) | (word >>> 31)) ^ sign;
			}
			low = packedLow;
			high = packedHigh;
		}
		countWidths(low, high, count);
		const width = widthFor(count, 1);
		if (triesPatches && width - widthFor(count, 0.9) > 1 && this.#writePatched(count)) return;
		this.#head(1, codeOf[aligned[width]!]!, count);
		this.#pack(low, high, 0, count, aligned[width]!);
		this.#finish();
	}

	/** Writes the distances to the smallest value, of which the largest 5% lose their upper bits, and these as patches behind them. */
	#writePatched(count: number): boolean {
		const low = this.#low;
		const high = this.#high;
		let baseLow = this.#leastLow;
		let baseHigh = this.#leastHigh;
		for (let i = 0; i < count; i++) {
			const word = low[i]!;
			reducedLow[i] = word - baseLow;
			reducedHigh[i] = high[i]! - baseHigh - (word >>> 0 < baseLow >>> 0 ? 1 : 0);
		}
		countWidths(reducedLow, reducedHigh, count);
		let width = widthFor(count, 0.95);
		const missing = widthFor(count, 1) - width;
		const isNegative = baseHigh < 0;
		if (isNegative) {
			baseLow = -baseLow | 0;
			baseHigh = baseLow === 0 ? -baseHigh | 0 : ~baseHigh;
		}
		const baseBits = bitsOf(baseLow, baseHigh);
		if (missing === 0) return false;
		// One bit is the sign. These are never more than eight, since runs of longer numbers have nothing to patch.
		const baseBytes = Math.ceil((closest[baseBits]! + 1) / 8);
		let patchWidth = closest[missing]!;
		if (patchWidth === 64) {
			// Gaps and patches have to fit into 64 bits.
			patchWidth = 56;
			width = 8;
		}
		let patches = 0;
		let last = 0;
		let widestGap = 0;
		for (let i = 0; i < count; i++) {
			const word = reducedLow[i]!;
			const upper = reducedHigh[i]!;
			if (bitsOf(word, upper) <= width) continue;
			let gap = i - last;
			last = i;
			for (; gap > 255; gap -= 255) {
				widestGap = 255;
				setEntry(patches++, 255, 0, 0, patchWidth);
			}
			widestGap = Math.max(widestGap, gap);
			if (width < 32) {
				setEntry(patches++, gap, (word >>> width) | (upper << (32 - width)), upper >>> width, patchWidth);
				reducedLow[i] = word & (2 ** width - 1);
				reducedHigh[i] = 0;
			} else {
				setEntry(patches++, gap, upper >>> (width - 32), 0, patchWidth);
				reducedHigh[i] = upper & (2 ** (width - 32) - 1);
			}
		}
		const gapWidth = widestGap === 0 ? 1 : closest[bitsOf(widestGap, 0)]!;
		this.#head(2, codeOf[width]!, count);
		this.#byte(((baseBytes - 1) << 5) | codeOf[patchWidth]!);
		this.#byte(((gapWidth - 1) << 5) | patches);
		if (isNegative) {
			if (baseBytes > 4) baseHigh |= 1 << (8 * baseBytes - 33);
			else baseLow |= 1 << (8 * baseBytes - 1);
		}
		this.#bytes(baseLow, baseHigh, baseBytes);
		this.#pack(reducedLow, reducedHigh, 0, count, width);
		this.#pack(patchLow, patchHigh, 0, patches, closest[gapWidth + patchWidth]!);
		this.#finish();
		return true;
	}
}

/** Puts a gap above the `width` bits of a patch. */
function setEntry(place: number, gap: number, low: number, high: number, width: number): void {
	patchLow[place] = width < 32 ? low | (gap << width) : low;
	patchHigh[place] = width < 32 ? gap >>> (32 - width) : high | (gap << (width - 32));
}
