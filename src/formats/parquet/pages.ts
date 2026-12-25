import { ByteReader } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { parquetError } from "../arrow/errors.ts";
import { bitWidth, RunDecoder } from "./bits.ts";
import { decompressPage } from "./codecs.ts";
import { type Decoder, type Dictionary, newDecoder, readDictionary } from "./decoders.ts";
import { type ColumnChunk, DATA_PAGE, DATA_PAGE_V2, DICTIONARY_PAGE, encodings, pageHeader } from "./metadata.ts";
import type { Leaf } from "./schema.ts";
import { readStruct, ThriftError } from "./thrift.ts";

/** The values of a page, and the levels that say which of them are there. */
export interface DataPage {
	/** With nulls and empty lists. */
	readonly count: number;
	/** Undefined if the column has no optional or repeated parts. */
	readonly definitions: Uint8Array | undefined;
	readonly repetitions: Uint8Array | undefined;
	readonly decoder: Decoder;
}

function checkLevels(levels: Uint8Array, count: number, max: number): void {
	// All levels of the bits that are used are fine then.
	if ((max & (max + 1)) === 0) return;
	let highest = 0;
	let lowest = 255;
	for (let i = 0; i < count; i++) {
		const level = levels[i]!;
		if (level > highest) highest = level;
		if (level < lowest) lowest = level;
	}
	if (highest > max) throw parquetError(`Malformed levels. min: ${lowest} max: ${highest} out of range.  Max Level: ${max}`);
}

function runLevels(bytes: Uint8Array, start: number, end: number, count: number, max: number): Uint8Array {
	const levels = new Uint8Array(count);
	const done = new RunDecoder(bytes, start, end, bitWidth(max)).readBytes(count, levels, 0);
	if (done !== count) throw parquetError(`Unexpected end of stream: Decoded values ${done} does not match expected ${count}`);
	checkLevels(levels, count, max);
	return levels;
}

/** The old way to pack levels starts with the highest bit. */
function packedLevels(bytes: Uint8Array, start: number, count: number, max: number): Uint8Array {
	const width = bitWidth(max);
	const levels = new Uint8Array(count);
	let bit = start * 8;
	for (let i = 0; i < count; i++) {
		let level = 0;
		for (let k = 0; k < width; k++, bit++) level |= ((bytes[bit >> 3]! >> (bit & 7)) & 1) << k;
		levels[i] = level;
	}
	checkLevels(levels, count, max);
	return levels;
}

/** Goes through the pages of one column of a row group. */
export class PageReader {
	readonly #leaf: Leaf;
	readonly #input: ByteReader;
	readonly #codec: number;
	readonly #total: number;
	#seen = 0;
	#dictionary: Dictionary | undefined;

	/** Old writers left the header of the dictionary page out of the size, so `padding` more bytes may belong to the column. */
	constructor(file: Uint8Array, { metadata = {} }: ColumnChunk, leaf: Leaf, padding: number) {
		this.#leaf = leaf;
		const { codec = 0, valueCount = 0, dataPageOffset = 0, dictionaryPageOffset = 0, compressedSize = 0 } = metadata;
		this.#codec = codec;
		this.#total = valueCount;
		const start = dictionaryPageOffset > 0 && dictionaryPageOffset < dataPageOffset ? dictionaryPageOffset : dataPageOffset;
		if (start < 0 || compressedSize < 0 || start + compressedSize > file.length) {
			throw parquetError("Invalid column metadata (corrupt file?)");
		}
		this.#input = new ByteReader(file, start, Math.min(file.length, start + compressedSize + padding));
	}

	/** Reads the next page with values; undefined if there are no more. */
	next(): DataPage | undefined {
		const input = this.#input;
		while (this.#seen < this.#total && !input.atEnd) {
			let header: ReturnType<typeof readStruct<typeof pageHeader>>;
			try {
				header = readStruct(input, pageHeader);
			} catch (error) {
				if (!(error instanceof ThriftError || error instanceof DbError)) throw error;
				const reason = error instanceof ThriftError ? error.message : "No more data to read.";
				throw parquetError(`Couldn't deserialize thrift: ${reason}\nDeserializing page header failed.\n`);
			}
			const { type, compressedSize = 0, uncompressedSize = 0 } = header;
			if (compressedSize < 0 || uncompressedSize < 0) throw parquetError("Invalid page header");
			const available = Math.min(compressedSize, input.remaining);
			const isKnown = type === DATA_PAGE || type === DATA_PAGE_V2 || type === DICTIONARY_PAGE;
			const count =
				(type === DATA_PAGE ? header.dataPage : type === DATA_PAGE_V2 ? header.dataPageV2 : header.dictionaryPage)?.valueCount ?? 0;
			if (isKnown && count < 0) throw parquetError("Invalid page header (negative number of values)");
			if (isKnown && available < compressedSize) {
				throw parquetError(`Unexpected end of stream: Page was smaller (${available}) than expected (${compressedSize})`);
			}
			const bytes = input.take(available);
			if (type === DICTIONARY_PAGE) {
				if (this.#dictionary) throw parquetError("Column cannot have more than one dictionary.");
				const page = decompressPage(this.#codec, bytes, uncompressedSize);
				this.#dictionary = readDictionary(this.#leaf, header.dictionaryPage?.encoding ?? 0, page, count);
			} else if (type === DATA_PAGE) {
				this.#seen += count;
				const { encoding = 0, definitionEncoding = 0, repetitionEncoding = 0 } = header.dataPage ?? {};
				const page = decompressPage(this.#codec, bytes, uncompressedSize);
				return this.#open(page, count, encoding, repetitionEncoding, definitionEncoding);
			} else if (type === DATA_PAGE_V2) {
				this.#seen += count;
				const { rowCount = 0, encoding = 0, definitionSize = 0, repetitionSize = 0, isCompressed = true } = header.dataPageV2 ?? {};
				if (rowCount < 0) throw parquetError("Invalid page header (negative number of rows)");
				if (definitionSize < 0 || repetitionSize < 0) throw parquetError("Invalid page header (negative levels byte length)");
				const levels = definitionSize + repetitionSize;
				let page = bytes;
				if (isCompressed && this.#codec !== 0) {
					if (compressedSize < levels || uncompressedSize < levels) throw parquetError("Invalid page header");
					const values = decompressPage(this.#codec, bytes.subarray(levels), uncompressedSize - levels);
					page = new Uint8Array(levels + values.length);
					page.set(bytes.subarray(0, levels));
					page.set(values, levels);
				}
				if (levels > page.length) throw parquetError("Data page too small for levels (corrupt header?)");
				return this.#openNew(page, count, encoding, repetitionSize, levels);
			}
		}
		return undefined;
	}

	#open(page: Uint8Array, count: number, encoding: number, repetitionEncoding: number, definitionEncoding: number): DataPage {
		const { maxDefinition, maxRepetition } = this.#leaf;
		let position = 0;
		const read = (levelEncoding: number, max: number): Uint8Array | undefined => {
			if (max === 0) return undefined;
			const available = page.length - position;
			if (levelEncoding === encodings.RLE) {
				if (available < 4) throw parquetError("Received invalid levels (corrupt data page?)");
				const size = new DataView(page.buffer, page.byteOffset + position, 4).getInt32(0, true);
				if (size < 0 || size > available - 4) throw parquetError("Received invalid number of bytes (corrupt data page?)");
				const start = position + 4;
				position = start + size;
				return runLevels(page, start, position, count, max);
			}
			if (levelEncoding !== encodings.BIT_PACKED) throw parquetError("Unknown encoding type for levels.");
			const size = Math.ceil((count * bitWidth(max)) / 8);
			if (size > available - 4) throw parquetError("Received invalid number of bytes (corrupt data page?)");
			const start = position;
			position += size;
			return packedLevels(page, start, count, max);
		};
		const repetitions = read(repetitionEncoding, maxRepetition);
		const definitions = read(definitionEncoding, maxDefinition);
		return { count, definitions, repetitions, decoder: this.#decoder(encoding, page, position, count) };
	}

	#openNew(page: Uint8Array, count: number, encoding: number, repetitionSize: number, levels: number): DataPage {
		const { maxDefinition, maxRepetition } = this.#leaf;
		return {
			count,
			repetitions: maxRepetition > 0 ? runLevels(page, 0, repetitionSize, count, maxRepetition) : undefined,
			definitions: maxDefinition > 0 ? runLevels(page, repetitionSize, levels, count, maxDefinition) : undefined,
			decoder: this.#decoder(encoding, page, levels, count),
		};
	}

	#decoder(encoding: number, page: Uint8Array, start: number, count: number): Decoder {
		return newDecoder(this.#leaf, encoding, this.#dictionary, page, start, page.length, count);
	}
}
