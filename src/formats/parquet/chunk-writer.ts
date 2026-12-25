import { ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { bitWidth } from "./bits.ts";
import { compressPage } from "./codecs.ts";
import { DictionaryEncoder, encodeRuns, type PlainValues, plainSize, runsBound, writePlain } from "./encode.ts";
import {
	type Codec,
	type ColumnMetadata,
	codecs,
	DATA_PAGE,
	DICTIONARY_PAGE,
	encodings,
	type PageHeader,
	pageHeader,
	type Statistics as WrittenStatistics,
} from "./metadata.ts";
import type { LeafData } from "./plan.ts";
import { newStatistics } from "./statistics.ts";
import { writeStruct } from "./thrift.ts";

export interface ChunkOptions {
	readonly codec: Codec;
	/** A page ends as soon as it has so many bytes. */
	readonly pageSize: number;
	/** So many entries are added to a page at a time. */
	readonly batchSize: number;
}

/** A dictionary that grows to so many bytes is given up, and the values are written as they are. */
const largestDictionary = 1024 * 1024;

interface Page {
	readonly header: PageHeader;
	readonly bytes: Uint8Array;
}

/** Puts values into the pages of one column. */
interface Encoder {
	readonly encoding: number;
	add(from: number, to: number): void;
	/** The bytes that the values of the page may take. */
	estimate(): number;
	/** Writes the values since the last page. */
	flush(out: ByteWriter): void;
}

class PlainEncoder implements Encoder {
	readonly encoding = encodings.PLAIN;
	readonly #values: PlainValues;
	#from = 0;
	#to = 0;

	constructor(values: PlainValues) {
		this.#values = values;
	}

	add(_from: number, to: number): void {
		this.#to = to;
	}

	estimate(): number {
		return plainSize(this.#values, this.#from, this.#to);
	}

	flush(out: ByteWriter): void {
		writePlain(this.#values, this.#from, this.#to, out);
		this.#from = this.#to;
	}
}

class IndexEncoder implements Encoder {
	readonly encoding = encodings.RLE_DICTIONARY;
	readonly dictionary: DictionaryEncoder;
	readonly #indexes: Int32Array;
	#from = 0;
	#to = 0;

	constructor(values: PlainValues) {
		this.dictionary = new DictionaryEncoder(values);
		this.#indexes = new Int32Array(values.size);
	}

	add(from: number, to: number): void {
		this.dictionary.encode(from, to, this.#indexes, from);
		this.#to = to;
	}

	estimate(): number {
		return 1 + runsBound(this.dictionary.bitWidth, this.#to - this.#from);
	}

	flush(out: ByteWriter): void {
		const width = this.dictionary.bitWidth;
		out.u8(width);
		encodeRuns(this.#indexes, this.#from, this.#to, width, out);
		this.#from = this.#to;
	}
}

/** Levels stand behind the number of their bytes. */
function writeLevels(levels: Uint8Array, from: number, to: number, max: number, out: ByteWriter): void {
	const start = out.length;
	out.i32(0);
	encodeRuns(levels, from, to, bitWidth(max), out);
	const size = out.length - start - 4;
	for (let i = 0; i < 4; i++) out.bytes[start + i] = size >>> (8 * i);
}

function checkSize(size: number, what: string): void {
	if (size > 2 ** 31 - 1) throw new DbError("CANNOT_COMPRESS", `${what} is too big: ${size}`);
}

/** Writes the pages of one column of a group of rows. Offsets are those from the first page. */
export function writeChunk(data: LeafData, options: ChunkOptions, out: ByteWriter): ColumnMetadata {
	const { leaf, definitions, repetitions, maxDefinition, maxRepetition } = data;
	const values = leaf.convert(data.column);
	const entries = definitions ? definitions.length : values.size;
	const metadata: ColumnMetadata = {
		type: leaf.physical,
		encodings: [],
		path: leaf.path,
		codec: codecs.indexOf(options.codec),
		valueCount: entries,
		uncompressedSize: 0,
		compressedSize: 0,
		dataPageOffset: -1,
	};
	const pageStatistics = newStatistics(values, leaf.order);
	const chunkStatistics = newStatistics(values, leaf.order);
	const countsNulls = maxDefinition === 1 && maxRepetition === 0;
	const body = new ByteWriter(4096);

	const compressed = (what: string): Uint8Array => {
		checkSize(body.length, `Uncompressed ${what}`);
		const bytes = compressPage(options.codec, body.view());
		checkSize(bytes.length, `Compressed ${what}`);
		return bytes;
	};
	const writePage = ({ header, bytes }: Page): void => {
		const start = out.length;
		writeStruct(out, pageHeader, header);
		const headerSize = out.length - start;
		out.append(bytes);
		if (header.type === DICTIONARY_PAGE) metadata.dictionaryPageOffset = metadata.compressedSize!;
		else if (metadata.dataPageOffset === -1) metadata.dataPageOffset = metadata.compressedSize!;
		metadata.uncompressedSize! += header.uncompressedSize! + headerSize;
		metadata.compressedSize! += header.compressedSize! + headerSize;
	};

	let encoder: Encoder = values.kind === "bits" ? new PlainEncoder(values) : new IndexEncoder(values);
	/** Pages wait for the dictionary, which stands before them. */
	let waiting: Page[] = [];
	let entry = 0;
	let row = 0;
	while (entry < entries) {
		let nextEntry = entry;
		let nextRow = row;
		while (true) {
			const lastEntry = Math.min(entries, nextEntry + options.batchSize);
			let lastRow = nextRow;
			if (definitions) for (let i = nextEntry; i < lastEntry; i++) lastRow += definitions[i] === maxDefinition ? 1 : 0;
			else lastRow += lastEntry - nextEntry;
			pageStatistics.add(nextRow, lastRow);
			encoder.add(nextRow, lastRow);
			nextEntry = lastEntry;
			nextRow = lastRow;
			if (encoder instanceof IndexEncoder && encoder.dictionary.byteSize >= largestDictionary) {
				encoder = new PlainEncoder(values);
				waiting = [];
				entry = 0;
				row = 0;
				break;
			}
			if (nextEntry < entries && encoder.estimate() < options.pageSize) continue;

			body.clear();
			if (repetitions) writeLevels(repetitions, entry, nextEntry, maxRepetition, body);
			if (definitions) writeLevels(definitions, entry, nextEntry, maxDefinition, body);
			encoder.flush(body);
			const bytes = compressed("page");
			const statistics: WrittenStatistics = pageStatistics.get();
			if (countsNulls) statistics.nullCount = nextEntry - entry - (nextRow - row);
			const page: Page = {
				header: {
					type: DATA_PAGE,
					uncompressedSize: body.length,
					compressedSize: bytes.length,
					dataPage: {
						valueCount: nextEntry - entry,
						encoding: encoder.encoding,
						definitionEncoding: encodings.RLE,
						repetitionEncoding: encodings.RLE,
						statistics,
					},
				},
				bytes,
			};
			chunkStatistics.merge(pageStatistics);
			pageStatistics.clear();
			if (encoder instanceof IndexEncoder) waiting.push({ ...page, bytes: bytes.slice() });
			else writePage(page);
			entry = nextEntry;
			row = nextRow;
			break;
		}
	}

	if (encoder instanceof IndexEncoder) {
		const { dictionary } = encoder;
		body.clear();
		dictionary.write(body);
		const bytes = compressed("dictionary page");
		writePage({
			header: {
				type: DICTIONARY_PAGE,
				uncompressedSize: body.length,
				compressedSize: bytes.length,
				dictionaryPage: { valueCount: dictionary.size, encoding: encodings.PLAIN },
			},
			bytes,
		});
		for (const page of waiting) writePage(page);
	}

	const statistics: WrittenStatistics = chunkStatistics.get();
	if (countsNulls) statistics.nullCount = entries - row;
	metadata.statistics = statistics;
	if (definitions) metadata.encodings!.push(encodings.RLE);
	metadata.encodings!.push(encodings.PLAIN);
	if (encoder instanceof IndexEncoder) metadata.encodings!.push(encodings.RLE_DICTIONARY);
	return metadata;
}
