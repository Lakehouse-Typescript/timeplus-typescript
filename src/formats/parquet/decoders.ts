import { type ArrowError, endOfStream, invalid, parquetError } from "../arrow/errors.ts";
import { RunDecoder, unpackBits, unpackBytes } from "./bits.ts";
import { encodings } from "./metadata.ts";
import type { Leaf } from "./schema.ts";
import { copyBytes, FixedValues, TextValues, type Values } from "./values.ts";

/** The ways in which Parquet writes the values of a page. */

export interface Decoder<V extends Values = Values> {
	/** Reads the next `count` values to the slots from `at` on. */
	read(count: number, out: V, at: number): void;
}

const wrongCount = (found: number, expected: number): ArrowError =>
	endOfStream(`Decoded values ${found} does not match expected ${expected}`);

/** The bytes per value; undefined for texts. */
export function widthOf({ physical, width }: Leaf): number | undefined {
	switch (physical) {
		case "BOOLEAN":
			return 1;
		case "INT32":
		case "FLOAT":
			return 4;
		case "INT64":
		case "DOUBLE":
			return 8;
		case "INT96":
			return 12;
		case "BYTE_ARRAY":
			return undefined;
		default:
			return width;
	}
}

class PlainFixed implements Decoder<FixedValues> {
	readonly #bytes: Uint8Array;
	#position: number;
	readonly #end: number;

	constructor(bytes: Uint8Array, start: number, end: number) {
		this.#bytes = bytes;
		this.#position = start;
		this.#end = end;
	}

	read(count: number, out: FixedValues, at: number): void {
		const size = count * out.width;
		if (this.#position + size > this.#end) throw endOfStream();
		out.bytes.set(this.#bytes.subarray(this.#position, this.#position + size), at * out.width);
		this.#position += size;
	}
}

class PlainBits implements Decoder<FixedValues> {
	readonly #bytes: Uint8Array;
	#bit: number;
	readonly #end: number;

	constructor(bytes: Uint8Array, start: number, end: number) {
		this.#bytes = bytes;
		this.#bit = start * 8;
		this.#end = end * 8;
	}

	read(count: number, out: FixedValues, at: number): void {
		if (this.#bit + count > this.#end) throw endOfStream();
		unpackBytes(this.#bytes, this.#bit, 1, count, out.bytes, at);
		this.#bit += count;
	}
}

class PlainTexts implements Decoder<TextValues> {
	readonly #bytes: Uint8Array;
	#position: number;
	readonly #end: number;

	constructor(bytes: Uint8Array, start: number, end: number) {
		this.#bytes = bytes;
		this.#position = start;
		this.#end = end;
	}

	read(count: number, out: TextValues, at: number): void {
		const bytes = this.#bytes;
		const { offsets } = out;
		let position = this.#position;
		const start = offsets[at]!;
		let total = start;
		for (let i = 1; i <= count; i++) {
			if (position + 4 > this.#end) throw endOfStream();
			const length = bytes[position]! | (bytes[position + 1]! << 8) | (bytes[position + 2]! << 16) | (bytes[position + 3]! << 24);
			if (length < 0 || length > 2 ** 31 - 5) throw invalid(`Invalid or corrupted value_len '${length}'`);
			position += 4 + length;
			if (position > this.#end) throw endOfStream();
			total += length;
			offsets[at + i] = total;
		}
		out.reserveChars(total);
		const { chars } = out;
		position = this.#position;
		for (let i = 0, to = start; i < count; i++) {
			position += 4;
			const next = offsets[at + i + 1]!;
			copyBytes(bytes, position, position + next - to, chars, to);
			position += next - to;
			to = next;
		}
		this.#position = position;
	}
}

class RunBits implements Decoder<FixedValues> {
	readonly #runs: RunDecoder;

	constructor(bytes: Uint8Array, start: number, end: number) {
		if (end - start < 4) throw parquetError(`Received invalid length : ${end - start} (corrupt data page?)`);
		const size = (bytes[start]! | (bytes[start + 1]! << 8) | (bytes[start + 2]! << 16) | (bytes[start + 3]! << 24)) >>> 0;
		if (size > end - start - 4) throw parquetError(`Received invalid number of bytes : ${size} (corrupt data page?)`);
		this.#runs = new RunDecoder(bytes, start + 4, start + 4 + size, 1);
	}

	read(count: number, out: FixedValues, at: number): void {
		if (this.#runs.readBytes(count, out.bytes, at) !== count) throw endOfStream();
	}
}

/** Reads the numbers of the entries of a dictionary. */
class Indexes {
	readonly #runs: RunDecoder;
	#indexes = new Int32Array(0);

	constructor(bytes: Uint8Array, start: number, end: number) {
		const width = start < end ? bytes[start]! : 0;
		if (width > 32) throw parquetError(`Invalid or corrupted bit_width ${width}. Maximum allowed is 32.`);
		this.#runs = new RunDecoder(bytes, start + 1, end, width);
	}

	read(count: number, size: number, outside: () => Error): Int32Array {
		if (this.#indexes.length < count) this.#indexes = new Int32Array(Math.max(count, 1024));
		const indexes = this.#indexes;
		if (this.#runs.read(count, indexes, 0) !== count) throw endOfStream();
		for (let i = 0; i < count; i++) if (indexes[i]! >>> 0 >= size) throw outside();
		return indexes;
	}
}

export interface Dictionary<V extends Values = Values> {
	readonly values: V;
	readonly size: number;
}

class DictionaryFixed implements Decoder<FixedValues> {
	readonly #indexes: Indexes;
	readonly #dictionary: Dictionary<FixedValues>;

	constructor(dictionary: Dictionary<FixedValues>, bytes: Uint8Array, start: number, end: number) {
		this.#dictionary = dictionary;
		this.#indexes = new Indexes(bytes, start, end);
	}

	read(count: number, out: FixedValues, at: number): void {
		const { values, size } = this.#dictionary;
		const indexes = this.#indexes.read(count, size, endOfStream);
		const { width } = out;
		if (width === 4) {
			const from = values.words;
			const to = out.words;
			for (let i = 0; i < count; i++) to[at + i] = from[indexes[i]!]!;
		} else if (width === 8) {
			const from = values.words;
			const to = out.words;
			for (let i = 0; i < count; i++) {
				const index = indexes[i]! * 2;
				to[2 * (at + i)] = from[index]!;
				to[2 * (at + i) + 1] = from[index + 1]!;
			}
		} else {
			const from = values.bytes;
			const to = out.bytes;
			for (let i = 0, place = at * width; i < count; i++) {
				const start = indexes[i]! * width;
				for (let k = 0; k < width; k++) to[place++] = from[start + k]!;
			}
		}
	}
}

class DictionaryTexts implements Decoder<TextValues> {
	readonly #indexes: Indexes;
	readonly #dictionary: Dictionary<TextValues>;

	constructor(dictionary: Dictionary<TextValues>, bytes: Uint8Array, start: number, end: number) {
		this.#dictionary = dictionary;
		this.#indexes = new Indexes(bytes, start, end);
	}

	read(count: number, out: TextValues, at: number): void {
		const { values, size } = this.#dictionary;
		const indexes = this.#indexes.read(count, size, () => invalid("Index not in dictionary bounds"));
		const { offsets } = out;
		let total = offsets[at]!;
		for (let i = 0; i < count; i++) {
			const index = indexes[i]!;
			total += values.offsets[index + 1]! - values.offsets[index]!;
			offsets[at + i + 1] = total;
		}
		out.reserveChars(total);
		for (let i = 0; i < count; i++) {
			const index = indexes[i]!;
			copyBytes(values.chars, values.offsets[index]!, values.offsets[index + 1]!, out.chars, offsets[at + i]!);
		}
	}
}

/** Differences between neighbours, packed in blocks. For numbers of 32 bits the high words stay 0. */
class DeltaPacked {
	readonly #bytes: Uint8Array;
	position: number;
	readonly #end: number;
	readonly #isLong: boolean;
	readonly #blocks: number;
	readonly #perBlock: number;
	/** How many values are still to come. */
	left: number;
	#isStarted = false;
	#lastLow: number;
	#lastHigh: number;
	#minLow = 0;
	#minHigh = 0;
	/** The widths of the small blocks, by their place in the bytes. */
	#widths = 0;
	#block = 0;
	#width = 0;
	#blockLeft = 0;
	#bit = 0;
	#low = new Int32Array(0);
	#high = new Int32Array(0);
	#zigzagHigh = 0;

	constructor(bytes: Uint8Array, start: number, end: number, isLong: boolean) {
		this.#bytes = bytes;
		this.position = start;
		this.#end = end;
		this.#isLong = isLong;
		const size = this.#varUInt();
		this.#blocks = this.#varUInt();
		this.left = this.#varUInt();
		this.#lastLow = this.#zigzag("InitHeader EOF");
		this.#lastHigh = this.#zigzagHigh;
		if (size === 0) throw parquetError("cannot have zero value per block");
		if (size % 128 !== 0) throw parquetError(`the number of values in a block must be multiple of 128, but it's ${size}`);
		if (this.#blocks === 0) throw parquetError("cannot have zero miniblock per block");
		this.#perBlock = Math.floor(size / this.#blocks);
		if (this.#perBlock === 0) throw parquetError("cannot have zero value per miniblock");
		if (this.#perBlock % 32 !== 0) {
			throw parquetError(`the number of values in a miniblock must be multiple of 32, but it's ${this.#perBlock}`);
		}
	}

	#varUInt(): number {
		let value = 0;
		let factor = 1;
		for (let i = 0; i < 5; i++) {
			if (this.position >= this.#end) break;
			const byte = this.#bytes[this.position++]!;
			value += (byte & 127) * factor;
			if (byte < 128) return value;
			factor *= 128;
		}
		throw endOfStream("InitHeader EOF");
	}

	/** Gives the low word and leaves the high one behind. */
	#zigzag(place: string): number {
		let low = 0;
		let high = 0;
		for (let shift = 0; ; shift += 7) {
			if (this.position >= this.#end || shift >= 70) throw endOfStream(place);
			const byte = this.#bytes[this.position++]!;
			const bits = byte & 127;
			if (shift < 32) low |= bits << shift;
			if (shift === 28) high |= bits >> 4;
			else if (shift > 28) high |= bits << (shift - 32);
			if (byte < 128) break;
		}
		const sign = -(low & 1);
		this.#zigzagHigh = this.#isLong ? (high >>> 1) ^ sign : 0;
		return this.#isLong ? ((low >>> 1) | (high << 31)) ^ sign : (low >>> 1) ^ sign;
	}

	#startBlock(): void {
		this.#minLow = this.#zigzag("InitBlock EOF");
		this.#minHigh = this.#zigzagHigh;
		this.#widths = this.position;
		this.position += this.#blocks;
		if (this.position > this.#end) throw endOfStream("Decode bit-width EOF");
		this.#block = 0;
		this.#openSmallBlock();
	}

	#openSmallBlock(): void {
		this.#width = this.#bytes[this.#widths + this.#block]!;
		if (this.#width > (this.#isLong ? 64 : 32)) throw parquetError("delta bit width larger than integer bit width");
		this.#blockLeft = this.#perBlock;
		this.#bit = this.position * 8;
		this.position += (this.#perBlock / 8) * this.#width;
	}

	/** Reads up to `count` values; those of 64 bits as two words. Gives how many there were. */
	read(count: number, out: Int32Array, at: number): number {
		const total = Math.min(count, this.left);
		if (total === 0) return 0;
		let done = 0;
		const isLong = this.#isLong;
		if (!this.#isStarted) {
			this.#isStarted = true;
			if (isLong) {
				out[2 * at] = this.#lastLow;
				out[2 * at + 1] = this.#lastHigh;
			} else out[at] = this.#lastLow;
			done = 1;
			if (this.left > 1) this.#startBlock();
		}
		while (done < total) {
			if (this.#blockLeft === 0) {
				if (++this.#block < this.#blocks) this.#openSmallBlock();
				else this.#startBlock();
			}
			const step = Math.min(this.#blockLeft, total - done);
			if (this.#bit + step * this.#width > this.#end * 8) throw endOfStream();
			if (isLong) this.#addLong(step, out, at + done);
			else this.#add(step, out, at + done);
			this.#bit += step * this.#width;
			this.#blockLeft -= step;
			done += step;
		}
		this.left -= total;
		// What is left of the last small block has to be there.
		if (this.left === 0 && this.position > this.#end) throw endOfStream();
		return total;
	}

	#add(count: number, out: Int32Array, at: number): void {
		const min = this.#minLow;
		let last = this.#lastLow;
		unpackBits(this.#bytes, this.#bit, this.#width, count, out, at);
		for (let i = at; i < at + count; i++) {
			last = (last + min + out[i]!) | 0;
			out[i] = last;
		}
		this.#lastLow = last;
	}

	#addLong(count: number, out: Int32Array, at: number): void {
		if (this.#low.length < count) {
			this.#low = new Int32Array(this.#perBlock);
			this.#high = new Int32Array(this.#perBlock);
		}
		const low = this.#low;
		const high = this.#high;
		const width = this.#width;
		if (width <= 32) {
			unpackBits(this.#bytes, this.#bit, width, count, low, 0);
			high.fill(0, 0, count);
		} else {
			for (let i = 0; i < count; i++) {
				unpackBits(this.#bytes, this.#bit + i * width, 32, 1, low, i);
				unpackBits(this.#bytes, this.#bit + i * width + 32, width - 32, 1, high, i);
			}
		}
		const minLow = this.#minLow >>> 0;
		const minHigh = this.#minHigh;
		let lastLow = this.#lastLow >>> 0;
		let lastHigh = this.#lastHigh;
		for (let i = 0, to = 2 * at; i < count; i++, to += 2) {
			const sum = lastLow + minLow + (low[i]! >>> 0);
			lastHigh = (lastHigh + minHigh + high[i]! + Math.floor(sum / 2 ** 32)) | 0;
			lastLow = sum >>> 0;
			out[to] = lastLow;
			out[to + 1] = lastHigh;
		}
		this.#lastLow = lastLow | 0;
		this.#lastHigh = lastHigh;
	}
}

class DeltaNumbers implements Decoder<FixedValues> {
	readonly #deltas: DeltaPacked;

	constructor(bytes: Uint8Array, start: number, end: number, isLong: boolean) {
		this.#deltas = new DeltaPacked(bytes, start, end, isLong);
	}

	read(count: number, out: FixedValues, at: number): void {
		const done = this.#deltas.read(count, out.words, at);
		if (done !== count) throw wrongCount(done, count);
	}
}

/** All lengths of a page, and where they end. */
function readLengths(bytes: Uint8Array, start: number, end: number): [lengths: Int32Array, position: number] {
	const deltas = new DeltaPacked(bytes, start, end, false);
	if (deltas.left > (end - start) * 64 * 8 + 1) throw endOfStream();
	const lengths = new Int32Array(deltas.left);
	deltas.read(lengths.length, lengths, 0);
	return [lengths, deltas.position];
}

/** All lengths of a page, and then the texts one behind the other. */
class DeltaLengthTexts implements Decoder<TextValues> {
	readonly #bytes: Uint8Array;
	readonly #lengths: Int32Array;
	#position: number;
	readonly #end: number;
	#next = 0;

	constructor(bytes: Uint8Array, start: number, end: number) {
		this.#bytes = bytes;
		this.#end = end;
		[this.#lengths, this.#position] = readLengths(bytes, start, end);
	}

	read(count: number, out: TextValues, at: number): void {
		const known = Math.min(count, this.#lengths.length - this.#next);
		const { offsets } = out;
		const start = offsets[at]!;
		let total = start;
		for (let i = 0; i < known; i++) {
			const length = this.#lengths[this.#next + i]!;
			if (length < 0) throw parquetError("negative string delta length");
			total += length;
			offsets[at + i + 1] = total;
		}
		const size = total - start;
		if (this.#position + size > this.#end) throw endOfStream();
		if (known < count) throw parquetError(`Expected to decode ${count} values, but decoded ${known} values.`);
		out.reserveChars(total);
		out.chars.set(this.#bytes.subarray(this.#position, this.#position + size), start);
		this.#position += size;
		this.#next += count;
	}
}

/** Texts of which each repeats the start of the one before. */
class DeltaTexts implements Decoder<TextValues> {
	readonly #bytes: Uint8Array;
	readonly #prefixes: Int32Array;
	readonly #suffixes: Int32Array;
	#position: number;
	readonly #end: number;
	#next = 0;
	#last: Uint8Array = new Uint8Array(0);

	constructor(bytes: Uint8Array, start: number, end: number) {
		this.#bytes = bytes;
		this.#end = end;
		let position: number;
		[this.#prefixes, position] = readLengths(bytes, start, end);
		[this.#suffixes, this.#position] = readLengths(bytes, position, end);
	}

	read(count: number, out: TextValues, at: number): void {
		const from = this.#next;
		const available = Math.min(count, this.#prefixes.length - from);
		const known = Math.min(available, this.#suffixes.length - from);
		const { offsets } = out;
		let total = offsets[at]!;
		let size = 0;
		for (let i = 0; i < known; i++) {
			const prefix = this.#prefixes[from + i]!;
			const suffix = this.#suffixes[from + i]!;
			if (suffix < 0) throw parquetError("negative string delta length");
			total += prefix + suffix;
			size += suffix;
			offsets[at + i + 1] = total;
		}
		if (this.#position + size > this.#end) throw endOfStream();
		if (known < available) throw endOfStream(`Read ${known}, expecting ${available} from suffix decoder`);
		if (available < count) throw wrongCount(available, count);
		if (count === 0) return;
		for (let i = 0; i < count; i++) {
			if (this.#prefixes[from + i]! < 0) throw parquetError("negative prefix length in DELTA_BYTE_ARRAY");
		}
		out.reserveChars(total);
		const { chars } = out;
		let before = this.#last;
		let beforeAt = 0;
		let beforeLength = before.length;
		for (let i = 0; i < count; i++) {
			const prefix = this.#prefixes[from + i]!;
			if (prefix > beforeLength) throw parquetError("prefix length too large in DELTA_BYTE_ARRAY");
			const start = offsets[at + i]!;
			copyBytes(before, beforeAt, beforeAt + prefix, chars, start);
			const suffix = this.#suffixes[from + i]!;
			copyBytes(this.#bytes, this.#position, this.#position + suffix, chars, start + prefix);
			this.#position += suffix;
			before = chars;
			beforeAt = start;
			beforeLength = prefix + suffix;
		}
		this.#last = chars.slice(beforeAt, beforeAt + beforeLength);
		this.#next += count;
	}
}

/** The same for texts that all have the same length. */
class DeltaFixedTexts implements Decoder<FixedValues> {
	readonly #texts: DeltaTexts;

	constructor(bytes: Uint8Array, start: number, end: number) {
		this.#texts = new DeltaTexts(bytes, start, end);
	}

	read(count: number, out: FixedValues, at: number): void {
		const { width } = out;
		const texts = new TextValues(count);
		this.#texts.read(count, texts, 0);
		const { offsets, chars } = texts;
		for (let i = 1; i <= count; i++) if (offsets[i] !== i * width) throw parquetError("Fixed length byte array length mismatch");
		out.bytes.set(chars.subarray(0, count * width), at * width);
	}
}

/** The first bytes of all values, then their second bytes, and so on. */
class SplitBytes implements Decoder<FixedValues> {
	readonly #bytes: Uint8Array;
	#position: number;
	/** The number of values, which is that of the page without nulls. */
	readonly #count: number;
	#left: number;

	constructor(bytes: Uint8Array, start: number, end: number, count: number, width: number, typeName: string) {
		const size = end - start;
		if (count * width < size) {
			throw parquetError(`Data size (${size}) is too small for the number of values in in BYTE_STREAM_SPLIT (${count})`);
		}
		if (size % width !== 0)
			throw parquetError(`ByteStreamSplit data size ${size} not aligned with type ${typeName} and byte_width: ${width}`);
		this.#bytes = bytes;
		this.#position = start;
		this.#count = size / width;
		this.#left = this.#count;
	}

	read(count: number, out: FixedValues, at: number): void {
		const known = Math.min(count, this.#left);
		if (known < count) throw wrongCount(known, count);
		const { width, bytes: to } = out;
		const bytes = this.#bytes;
		for (let k = 0; k < width; k++) {
			let from = this.#position + k * this.#count;
			for (let i = at * width + k, stop = i + count * width; i < stop; i += width) to[i] = bytes[from++]!;
		}
		this.#position += count;
		this.#left -= count;
	}
}

/** Reads the values that stand in `bytes[start, end)` with an encoding. `count` includes nulls. */
export function newDecoder(
	leaf: Leaf,
	encoding: number,
	dictionary: Dictionary | undefined,
	bytes: Uint8Array,
	start: number,
	end: number,
	count: number,
): Decoder {
	const { physical } = leaf;
	const isText = physical === "BYTE_ARRAY";
	switch (encoding) {
		case encodings.PLAIN:
			if (isText) return new PlainTexts(bytes, start, end) as Decoder;
			return new (physical === "BOOLEAN" ? PlainBits : PlainFixed)(bytes, start, end) as Decoder;
		case encodings.PLAIN_DICTIONARY:
		case encodings.RLE_DICTIONARY:
			if (!dictionary) throw parquetError("Dictionary page must be before data page.");
			if (isText) return new DictionaryTexts(dictionary as Dictionary<TextValues>, bytes, start, end) as Decoder;
			return new DictionaryFixed(dictionary as Dictionary<FixedValues>, bytes, start, end) as Decoder;
		case encodings.RLE:
			if (physical !== "BOOLEAN") throw parquetError("RLE encoding only supports BOOLEAN");
			return new RunBits(bytes, start, end) as Decoder;
		case encodings.DELTA_BINARY_PACKED:
			if (physical !== "INT32" && physical !== "INT64") throw parquetError("DELTA_BINARY_PACKED decoder only supports INT32 and INT64");
			return new DeltaNumbers(bytes, start, end, physical === "INT64") as Decoder;
		case encodings.DELTA_LENGTH_BYTE_ARRAY:
			if (!isText) throw parquetError("DELTA_LENGTH_BYTE_ARRAY only supports BYTE_ARRAY");
			return new DeltaLengthTexts(bytes, start, end) as Decoder;
		case encodings.DELTA_BYTE_ARRAY:
			if (physical === "FIXED_LEN_BYTE_ARRAY") return new DeltaFixedTexts(bytes, start, end) as Decoder;
			if (!isText) throw parquetError("DELTA_BYTE_ARRAY only supports BYTE_ARRAY and FIXED_LEN_BYTE_ARRAY");
			return new DeltaTexts(bytes, start, end) as Decoder;
		case encodings.BYTE_STREAM_SPLIT:
			if (isText || physical === "BOOLEAN" || physical === "INT96") {
				throw parquetError("BYTE_STREAM_SPLIT only supports FLOAT, DOUBLE, INT32, INT64 and FIXED_LEN_BYTE_ARRAY");
			}
			return new SplitBytes(bytes, start, end, count, widthOf(leaf)!, physical) as Decoder;
		default:
			throw parquetError("Unknown encoding type.");
	}
}

/** Reads the entries of a dictionary page. */
export function readDictionary(leaf: Leaf, encoding: number, bytes: Uint8Array, count: number): Dictionary {
	if (encoding !== encodings.PLAIN && encoding !== encodings.PLAIN_DICTIONARY) {
		throw parquetError("Not yet implemented: only plain dictionary encoding has been implemented.");
	}
	if (leaf.physical === "BOOLEAN") throw parquetError("Not yet implemented: Dictionary encoding not implemented for boolean type.");
	const width = widthOf(leaf);
	// Every value takes at least so many bytes, so a count that is too large for the page ends here.
	if (count * (width ?? 4) > bytes.length) throw endOfStream();
	const values = width === undefined ? new TextValues(count) : new FixedValues(width, count);
	const decoder = newDecoder(leaf, encodings.PLAIN, undefined, bytes, 0, bytes.length, count);
	decoder.read(count, values, 0);
	return { values, size: count };
}
