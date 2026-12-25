import { type Column, ColumnFixedString, ColumnString, ColumnVector, ColumnWide } from "../../columns/index.ts";
import { TimeZone } from "../../common/time-zone.ts";
import type { ArrowArray, ArrowBatch } from "../arrow/types.ts";
import { nameOfPart, parseError, unpackStream } from "./blocks.ts";
import { DecimalReader } from "./decimals.ts";
import { type OrcColumn, type OrcFile, stripeFooter } from "./file.ts";
import { type ColumnEncoding, type StreamKind, streamKinds } from "./messages.ts";
import { type IntegerDecoder, integerDecoder, readBits, readByteRuns } from "./runs.ts";

/** 2015-01-01, from which the seconds of times are counted on the clock of the writer. */
export const EPOCH = 1_420_070_400;

/** Encodings of columns. */
const encodings = ["direct", "dictionary", "direct 2", "dictionary 2"] as const;

/** Reads the columns of one stripe, a group of rows. */
export class StripeReader {
	readonly rows: number;
	readonly #file: OrcFile;
	/** Streams by the column and the kind: where they stand in the file. */
	readonly #streams = new Map<string, { offset: number; length: number; place: number }>();
	readonly #encodings: readonly ColumnEncoding[];
	readonly #zoneName: string;
	readonly #stripe: number;

	constructor(file: OrcFile, stripe: number) {
		this.#file = file;
		this.#stripe = stripe;
		const { offset = 0, numberOfRows = 0 } = file.stripes[stripe]!;
		this.rows = numberOfRows;
		const { streams = [], columns = [], writerTimezone = "" } = stripeFooter(file, stripe);
		let at = offset;
		for (const [place, { kind, column = 0, length = 0 }] of streams.entries()) {
			const name = `${column} ${kind}`;
			if (kind !== undefined && !this.#streams.has(name)) this.#streams.set(name, { offset: at, length, place });
			at += length;
		}
		this.#encodings = columns;
		this.#zoneName = writerTimezone;
	}

	/** Some columns of the table by their places; each is read when it is asked for. */
	batch(places: readonly number[]): ArrowBatch {
		const { rows } = this;
		const { root } = this.#file;
		let nulls: Uint8Array | undefined | false = false;
		return {
			rows,
			fields: places.map((place) => root.fields[place]!),
			array: (column) => {
				if (nulls === false) nulls = this.#nulls(root, rows, undefined);
				return this.#read(root.children[places[column]!]!, rows, nulls);
			},
		};
	}

	#stream({ id }: OrcColumn, kind: StreamKind): Uint8Array | undefined {
		const found = this.#streams.get(`${id} ${streamKinds[kind]}`);
		if (!found) return undefined;
		const { bytes, codec, blockSize, stripes } = this.#file;
		const { offset: start = 0, indexLength = 0, dataLength = 0 } = stripes[this.#stripe]!;
		const { offset, length, place } = found;
		if (offset + length > start + indexLength + dataLength) {
			throw parseError(
				`Malformed stream meta at stream index ${place} in stripe ${this.#stripe}: streamOffset=${offset}, streamLength=${length}, stripeOffset=${start}, stripeIndexLength=${indexLength}, stripeDataLength=${dataLength}`,
			);
		}
		return unpackStream(bytes.subarray(offset, offset + length), codec, blockSize);
	}

	#needed(column: OrcColumn, kind: StreamKind, owner: string): Uint8Array {
		const stream = this.#stream(column, kind);
		if (stream) return stream;
		throw parseError(`${streamNames[kind]} stream not found in ${owner}`);
	}

	#nameOf({ id }: OrcColumn, kind: StreamKind): string {
		const { offset, length } = this.#streams.get(`${id} ${streamKinds[kind]}`)!;
		return nameOfPart(this.#file.codec, offset, length);
	}

	#version({ id }: OrcColumn): 1 | 2 {
		const encoding = encodings[this.#encodings[id]!.kind ?? 0];
		if (!encoding) throw parseError("Unknown encoding in convertRleVersion");
		return encoding.endsWith("2") ? 2 : 1;
	}

	#integers(column: OrcColumn, kind: StreamKind, owner: string, isSigned: boolean): IntegerDecoder {
		const version = this.#version(column);
		return integerDecoder(this.#needed(column, kind, owner), version, isSigned);
	}

	/** Marks the rows that are null; those of a null struct are, too. */
	#nulls(column: OrcColumn, length: number, outer: Uint8Array | undefined): Uint8Array | undefined {
		const stream = this.#stream(column, "present");
		if (!stream) return outer;
		let count = length;
		if (outer) for (let i = 0; i < length; i++) count -= outer[i]!;
		const present = readBits(stream, count);
		if (!outer) {
			let nullCount = 0;
			for (let i = 0; i < length; i++) nullCount += present[i]! ^= 1;
			return nullCount > 0 ? present : undefined;
		}
		const nulls = new Uint8Array(length);
		for (let i = 0, next = 0; i < length; i++) nulls[i] = outer[i] === 1 ? 1 : 1 - present[next++]!;
		return nulls;
	}

	#read(column: OrcColumn, length: number, outer: Uint8Array | undefined): ArrowArray {
		const nulls = this.#nulls(column, length, outer);
		const { type, children } = column;
		const array = { type, length, nulls };
		switch (column.kind) {
			case "struct":
				if (this.#encodings[column.id]!.kind) throw parseError("Unknown encoding for StructColumnReader");
				return { ...array, children: children.map((child) => this.#read(child, length, nulls)) };
			case "list": {
				const { offsets, total } = this.#lengths(column, "List column", length, nulls);
				return { ...array, offsets, children: [this.#read(children[0]!, total, undefined)] };
			}
			case "map": {
				const { offsets, total } = this.#lengths(column, "Map column", length, nulls);
				const parts = children.map((child) => this.#read(child, total, undefined));
				const entry = (type as { item: { type: ArrowArray["type"] } }).item.type;
				return { ...array, offsets, children: [{ type: entry, length: total, children: parts }] };
			}
			case "union":
				return array;
			default:
				return { ...array, values: this.#values(column, length, nulls) };
		}
	}

	/** Reads how long rows are and gives where they start and end. */
	#lengths(column: OrcColumn, owner: string, length: number, nulls?: Uint8Array): { offsets: Uint32Array; total: number } {
		return addLengths(this.#integers(column, "length", owner, false), length, nulls);
	}

	#values(column: OrcColumn, length: number, nulls: Uint8Array | undefined): Column {
		switch (column.kind) {
			case "boolean":
				return new ColumnVector("u8", spread(readBits(this.#needed(column, "data", "Boolean column"), countValues(length, nulls)), nulls));
			case "byte": {
				const bytes = readByteRuns(this.#needed(column, "data", "Byte column"), countValues(length, nulls));
				return new ColumnVector("i8", new Int8Array(spread(bytes, nulls).buffer));
			}
			case "short":
				return new ColumnVector("i16", Int16Array.from(this.#integers(column, "data", "Integer column", true).readWords(length, nulls)));
			case "int":
			case "date":
				return new ColumnVector("i32", this.#integers(column, "data", "Integer column", true).readWords(length, nulls));
			case "long": {
				const pairs = this.#integers(column, "data", "Integer column", true).readPairs(length, nulls);
				return new ColumnVector("i64", new BigInt64Array(pairs.buffer));
			}
			case "float":
				return new ColumnVector("f32", new Float32Array(this.#floats(column, 4, length, nulls)));
			case "double":
				return new ColumnVector("f64", new Float64Array(this.#floats(column, 8, length, nulls)));
			case "timestamp":
				return new ColumnVector("i64", this.#times(column, length, nulls));
			case "decimal":
				return this.#decimals(column, length, nulls);
			case "char":
				return toFixed(this.#texts(column, length, nulls), (column.type as { width: number }).width);
			default:
				return this.#texts(column, length, nulls);
		}
	}

	#floats(column: OrcColumn, width: 4 | 8, length: number, nulls: Uint8Array | undefined): ArrayBuffer {
		const stream = this.#needed(column, "data", "Double column");
		const size = countValues(length, nulls) * width;
		if (size > stream.length) throw parseError("bad read in DoubleColumnReader::next()");
		const bytes = stream.slice(0, size).buffer as ArrayBuffer;
		if (!nulls) return bytes;
		const words = new Uint32Array(bytes);
		const step = width >> 2;
		const out = new Uint32Array(length * step);
		for (let i = 0, from = 0; i < length; i++) {
			if (nulls[i] === 1) continue;
			for (let k = 0; k < step; k++) out[i * step + k] = words[from++]!;
		}
		return out.buffer;
	}

	#texts(column: OrcColumn, length: number, nulls: Uint8Array | undefined): ColumnString {
		const encoding = encodings[this.#encodings[column.id]!.kind ?? 0];
		if (encoding?.startsWith("dictionary")) return this.#entries(column, length, nulls);
		const owner = "StringDirectColumn";
		const { offsets, total } = this.#lengths(column, owner, length, nulls);
		const chars = this.#needed(column, "data", owner);
		if (total > chars.length) throw parseError("failed to read in StringDirectColumnReader.next");
		return new ColumnString(offsets, chars.subarray(0, total));
	}

	/** Texts that are kept once each, with their numbers in the rows. */
	#entries(column: OrcColumn, length: number, nulls: Uint8Array | undefined): ColumnString {
		const owner = "StringDictionaryColumn";
		const rows = this.#integers(column, "data", owner, false).readWords(length, nulls);
		const size = this.#encodings[column.id]!.dictionarySize ?? 0;
		let starts: Uint32Array = new Uint32Array(1);
		let total = 0;
		if (size > 0) ({ offsets: starts, total } = addLengths(this.#integers(column, "length", owner, false), size));
		const chars = total > 0 ? this.#needed(column, "dictionaryData", owner) : new Uint8Array(0);
		if (chars.length < total) throw parseError("bad read in readFully");
		const offsets = new Uint32Array(length + 1);
		let bytes = 0;
		for (let i = 0; i < length; i++) {
			if (nulls === undefined || nulls[i] === 0) {
				const entry = rows[i]!;
				if (entry < 0 || entry >= size) throw parseError("Entry index out of range in StringDictionaryColumn");
				bytes += starts[entry + 1]! - starts[entry]!;
			}
			offsets[i + 1] = bytes;
		}
		if (bytes > 0xffff_ffff) throw tooLong();
		const out = new Uint8Array(bytes);
		for (let i = 0; i < length; i++) {
			let at = offsets[i]!;
			const end = offsets[i + 1]!;
			if (at === end) continue;
			let from = starts[rows[i]!]!;
			if (end - at > 32) out.set(chars.subarray(from, from + end - at), at);
			else while (at < end) out[at++] = chars[from++]!;
		}
		return new ColumnString(offsets, out);
	}

	/** Times as nanoseconds since 1970: what the clock of the writer showed counts, as if it had been in UTC. */
	#times(column: OrcColumn, length: number, nulls: Uint8Array | undefined): BigInt64Array {
		const owner = "Timestamp column";
		const seconds = this.#integers(column, "data", owner, true).readPairs(length, nulls);
		const nanos = this.#integers(column, "secondary", owner, false).readPairs(length, nulls);
		const name = this.#zoneName;
		const zone = name === "" || name === "GMT" || name === "UTC" ? undefined : zoneByName(name);
		// The epoch on the clock of the writer.
		const epoch = EPOCH - (zone?.offsetAt(EPOCH) ?? 0);
		let from = 0;
		let until = 0;
		let offset = 0;
		for (let i = 0; i < length; i++) {
			if (nulls?.[i] === 1) continue;
			let shift = epoch;
			let time = seconds[2 * i + 1]! * 2 ** 32 + (seconds[2 * i]! >>> 0) + epoch;
			if (zone) {
				if (time < from || time >= until) {
					if (zone.seek(time)) ({ from, until, offset } = zone);
					else offset = zone.offsetAt(time);
				}
				time += offset;
				shift += offset;
			}
			// The lowest three bits say how many zeros are left out behind the digits.
			const packed = nanos[2 * i]! >>> 0;
			const zeros = packed & 7;
			let nano = (nanos[2 * i + 1]! * 2 ** 32 + (packed - zeros)) / 8;
			if (zeros > 0) nano *= 10 ** (zeros + 1);
			if (time < 0 && nano > 999_999) shift -= 1;
			// time * 10^9 + nano, of which only 64 bits count: Proton itself writes times before 1970 so far off that nothing else gives them back.
			let low = (seconds[2 * i]! >>> 0) + shift;
			const high = seconds[2 * i + 1]! + Math.floor(low / 2 ** 32);
			low >>>= 0;
			const middle = (low >>> 16) * 1e9;
			const sum = (low & 65535) * 1e9 + nano + (middle % 65536) * 65536;
			seconds[2 * i] = sum;
			seconds[2 * i + 1] = Math.imul(high, 1e9) + Math.floor(middle / 65536) + Math.floor(sum / 2 ** 32);
		}
		return new BigInt64Array(seconds.buffer);
	}

	#decimals(column: OrcColumn, length: number, nulls: Uint8Array | undefined): Column {
		const { precision, scale } = column;
		const isShort = precision > 0 && precision <= 18;
		if (isShort && this.#file.hasShortDecimals) {
			const stream = this.#stream(column, "data");
			if (!stream) throw parseError(`DATA stream not found in Decimal64V2 column. ColumnId=${column.id}`);
			const decoder = integerDecoder(stream, 2, true);
			if (precision <= 9) return new ColumnVector("i32", decoder.readWords(length, nulls));
			return new ColumnVector("i64", new BigInt64Array(decoder.readPairs(length, nulls).buffer));
		}
		const owner = "Decimal64Column";
		const reader = new DecimalReader(this.#needed(column, "data", owner), this.#nameOf(column, "data"));
		const scales = this.#integers(column, "secondary", owner, true).readWords(length, nulls);
		if (isShort) {
			const pairs = reader.read64(scales, scale, nulls);
			if (precision > 9) return new ColumnVector("i64", new BigInt64Array(pairs.buffer));
			const words = new Int32Array(length);
			for (let i = 0; i < length; i++) words[i] = pairs[2 * i]!;
			return new ColumnVector("i32", words);
		}
		return new ColumnWide("i128", new BigUint64Array(reader.read128(scales, precision === 0 ? 6 : scale, nulls).buffer));
	}
}

const streamNames: Readonly<Record<StreamKind, string>> = {
	present: "PRESENT",
	data: "DATA",
	length: "LENGTH",
	dictionaryData: "DICTIONARY_DATA",
	secondary: "SECONDARY",
	rowIndex: "ROW_INDEX",
};

const tooLong = () => parseError("A column of a stripe has more than 4294967295 entries or bytes");

function zoneByName(name: string): TimeZone {
	if (TimeZone.exists(name)) return TimeZone.get(name);
	throw parseError(`Can't open /usr/share/zoneinfo/${name}`);
}

function countValues(length: number, nulls: Uint8Array | undefined): number {
	let count = length;
	if (nulls) for (let i = 0; i < length; i++) count -= nulls[i]!;
	return count;
}

/** Puts bytes to the rows that are not null. */
function spread(bytes: Uint8Array, nulls: Uint8Array | undefined): Uint8Array<ArrayBuffer> {
	if (!nulls) return bytes as Uint8Array<ArrayBuffer>;
	const out = new Uint8Array(nulls.length);
	for (let i = 0, from = 0; i < out.length; i++) if (nulls[i] === 0) out[i] = bytes[from++]!;
	return out;
}

/** Turns lengths into the places where rows start. */
function addLengths(decoder: IntegerDecoder, length: number, nulls?: Uint8Array): { offsets: Uint32Array; total: number } {
	const lengths = decoder.readWords(length, nulls);
	const offsets = new Uint32Array(length + 1);
	let total = 0;
	for (let i = 0; i < length; i++) {
		total += lengths[i]! >>> 0;
		offsets[i + 1] = total;
	}
	if (total > 0xffff_ffff) throw tooLong();
	return { offsets, total };
}

function toFixed({ offsets, chars, size }: ColumnString, width: number): ColumnFixedString {
	const out = new Uint8Array(size * width);
	for (let i = 0; i < size; i++) out.set(chars.subarray(offsets[i]!, Math.min(offsets[i + 1]!, offsets[i]! + width)), i * width);
	return new ColumnFixedString(width, out);
}
