import type { ByteReader } from "../../common/bytes.ts";
import { type ArrayData, type DictionaryParts, isUnion, layoutOf, toArray } from "./array-data.ts";
import { lz4FrameDecoded, zstdDecoded } from "./body-codecs.ts";
import { ArrowError, invalid } from "./errors.ts";
import {
	type ArrowSchema,
	type BatchPlaces,
	type BlockPlace,
	batchOf,
	checkMessage,
	dictionaryOf,
	type FileFooter,
	type Message,
	partsOf,
	readFooter,
	readMessage,
	schemaOf,
	schemaOfMessage,
} from "./messages.ts";
import type { ArrowBatch, ArrowType } from "./types.ts";

const MOST_DEPTH = 64;
/** The server does not get memory for more. */
const MOST_BYTES = 2 ** 40;
const ioError = (text: string): ArrowError => new ArrowError("IOError", text);

/** Takes the arrays of a batch out of its bytes in the order in which they were written. */
class ArrayLoader {
	readonly #places: BatchPlaces;
	readonly #body: Uint8Array;
	#node = 0;
	#buffer = 0;
	#view = 0;

	constructor(places: BatchPlaces, body: Uint8Array) {
		this.#places = places;
		// Node Buffer.slice aliases the entire backing store. Borrow just the body
		// as a plain view so numeric and offset slices own exactly their bytes.
		this.#body = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
	}

	#bytes(): Uint8Array {
		const { buffers } = this.#places;
		if (!buffers) throw ioError("Unexpected null field RecordBatch.buffers in flatbuffer-encoded metadata");
		const number = this.#buffer;
		const place = buffers[number];
		if (!place) throw ioError("buffer_index out of range.");
		const { offset, length } = place;
		if (length === 0) return new Uint8Array(0);
		if (offset < 0) throw invalid(`Negative offset for reading buffer ${number}`);
		if (length < 0) throw invalid(`Negative length for reading buffer ${number}`);
		if (offset % 8 !== 0) throw invalid(`Buffer ${number} did not start on 8-byte aligned offset: ${offset}`);
		if (offset > this.#body.length) {
			throw ioError(`Read out of bounds (offset = ${offset}, size = ${length}) in file of size ${this.#body.length}`);
		}
		return this.#body.subarray(offset, offset + length);
	}

	/** How many buffers with long texts the next column of views has. */
	#viewBuffers(): number {
		const { viewBuffers } = this.#places;
		if (!viewBuffers) throw ioError("Unexpected null field RecordBatch.variadicBufferCounts in flatbuffer-encoded metadata");
		const count = viewBuffers[this.#view++];
		if (count === undefined) throw ioError("variadic_count_index out of range.");
		if (count < 0 || count > 2 ** 31 - 1) {
			throw ioError(`variadic_count must be representable as a positive int32_t, got ${count}.`);
		}
		return count;
	}

	load(type: ArrowType, depth = MOST_DEPTH): ArrayData {
		if (depth <= 0) throw invalid("Max recursion depth reached");
		const { nodes, hasUnionNulls } = this.#places;
		if (!nodes) throw ioError("Unexpected null field Table.nodes in flatbuffer-encoded metadata");
		const node = nodes[this.#node++];
		if (!node) throw invalid("Ran out of field metadata, likely malformed");
		const { length, nullCount } = node;
		if (type.id === "null") return { type, length, nullCount: length, buffers: [], children: [] };
		const buffers: (Uint8Array | undefined)[] = [];
		// Arrays without rows have places for their buffers, but these need not be right.
		const isSkipped = length <= 0 && !hasOffsets(type);
		for (const kind of layoutOf(type)) {
			if (kind === "nulls") {
				if (isUnion(type) && !hasUnionNulls) {
					buffers.push(undefined);
					continue;
				}
				if (nullCount === 0) buffers.push(undefined);
				else {
					if (isUnion(type)) throw invalid("Cannot read pre-1.0.0 Union array with top-level validity bitmap");
					buffers.push(this.#bytes());
				}
			} else buffers.push(isSkipped ? undefined : this.#bytes());
			this.#buffer++;
		}
		if (type.id === "binary_view" || type.id === "utf8_view") {
			for (let left = this.#viewBuffers(); left > 0; left--) {
				buffers.push(this.#bytes());
				this.#buffer++;
			}
		}
		const children = type.id === "dictionary" ? [] : partsOf(type).map((part) => this.load(part.type, depth - 1));
		return { type, length, nullCount, buffers, children };
	}
}

const hasOffsets = (type: ArrowType): boolean => {
	const [, kind] = layoutOf(type);
	return kind === "offsets" || kind === "long offsets" || type.id === "fixed_size_binary" || type.id.endsWith("_view");
};

/** Turns numbers of the other byte order around. */
function swapBytes(data: ArrayData): void {
	for (const [i, kind] of layoutOf(data.type).entries()) {
		const bytes = data.buffers[i];
		const width =
			kind === "offsets"
				? 4
				: kind === "long offsets"
					? 8
					: typeof kind === "object" && data.type.id !== "fixed_size_binary"
						? kind.width
						: 1;
		if (!bytes || width === 1) continue;
		const { id } = data.type;
		const part = id === "day_time_interval" ? 4 : width;
		const swapped = bytes.slice();
		for (let at = 0; at + part <= swapped.length; at += part) swapped.subarray(at, at + part).reverse();
		data.buffers[i] = swapped;
	}
	data.children.forEach(swapBytes);
}

function decompressBuffers(data: ArrayData, decode: (bytes: Uint8Array, size: number) => Uint8Array): void {
	data.buffers = data.buffers.map((bytes) => {
		if (!bytes || bytes.length === 0) return bytes;
		if (bytes.length < 8) {
			throw invalid("Likely corrupted message, compressed buffers are larger than 8 bytes by construction");
		}
		const size = Number(new DataView(bytes.buffer, bytes.byteOffset, 8).getBigInt64(0, true));
		// Later versions keep a buffer as it is if it does not become smaller, and say so with -1.
		if (size === -1) return bytes.subarray(8);
		if (size < 0) throw invalid("negative malloc size");
		if (size > MOST_BYTES) throw new ArrowError("Out of memory", `malloc of size ${Math.ceil(size / 64) * 64} failed`);
		const decoded = decode(bytes.subarray(8), size);
		if (decoded.length !== size) {
			throw invalid(`Failed to fully decompress buffer, expected ${size} bytes but decompressed ${decoded.length}`);
		}
		return decoded;
	});
	for (const child of data.children) decompressBuffers(child, decode);
}

/** What files and streams have in common: columns, and dictionaries that batches refer to. */
class BatchReader {
	readonly schema: ArrowSchema;
	readonly #dictionaries = new Map<number, DictionaryParts>();

	constructor(schema: ArrowSchema) {
		this.schema = schema;
	}

	/** The number of dictionaries that columns need. */
	get dictionaryCount(): number {
		return new Set(this.schema.dictionaryIds.values()).size;
	}

	#finish(data: ArrayData, { codec }: BatchPlaces): void {
		if (codec !== "none") decompressBuffers(data, codec === "zstd" ? zstdDecoded : lz4FrameDecoded);
		if (this.schema.isBigEndian) swapBytes(data);
	}

	/** Reads a dictionary, or more values of one. Gives true if it takes the place of an older one. */
	readDictionary(message: Message, body: Uint8Array): boolean {
		const places = dictionaryOf(message);
		const { id, isDelta } = places;
		const type = this.schema.dictionaryTypes.get(id);
		if (!type) throw new ArrowError("Key error", `No record of dictionary type with id ${id}`);
		const data = new ArrayLoader(places, body).load(type);
		this.#finish(data, places);
		const known = this.#dictionaries.get(id);
		if (isDelta) {
			if (!known) throw new ArrowError("Key error", `Dictionary with id ${id} not found`);
			this.#dictionaries.set(id, { parts: [...known.parts, data] });
			return false;
		}
		this.#dictionaries.set(id, { parts: [data] });
		return known !== undefined;
	}

	/** Gives every array of indexes its dictionary, for which only the place of the field counts. */
	#resolve(data: ArrayData, place: string): void {
		if (data.type.id === "dictionary") {
			const id = this.schema.dictionaryIds.get(place)!;
			const dictionary = this.#dictionaries.get(id);
			if (!dictionary) throw new ArrowError("Key error", `Dictionary with id ${id} not found`);
			for (const part of dictionary.parts) {
				if (dictionary.parts.length > 1 && holdsUnresolved(part)) {
					throw new ArrowError("NotImplemented", "Encountered delta dictionary with an unresolved nested dictionary");
				}
				for (const [i, child] of part.children.entries()) this.#resolve(child, `${place}.${i}`);
			}
			data.dictionary = dictionary;
		}
		for (const [i, child] of data.children.entries()) this.#resolve(child, `${place}.${i}`);
	}

	readBatch(message: Message, body: Uint8Array): ArrowBatch {
		const places = batchOf(message);
		const { fields } = this.schema;
		const loader = new ArrayLoader(places, body);
		const columns = fields.map(({ type }) => {
			const data = loader.load(type);
			if (data.length !== places.length) throw ioError("Array length did not match record batch length");
			return data;
		});
		for (const [i, column] of columns.entries()) this.#resolve(column, `${i}`);
		for (const column of columns) this.#finish(column, places);
		return { rows: places.length, fields, array: (column) => toArray(columns[column]!) };
	}
}

const holdsUnresolved = ({ type, dictionary, children }: ArrayData): boolean =>
	(type.id === "dictionary" && !dictionary) || children.some(holdsUnresolved);

const CONTINUATION = -1;

interface FoundMessage {
	readonly message: Message;
	readonly body: Uint8Array;
}

/** Reads messages that stand one behind the other until one says that it is the last. */
export class ArrowStreamReader {
	#batches: BatchReader | undefined;
	/** How many dictionaries were read. All of them have to come before the first batch. */
	#dictionaries = 0;
	#hasDictionaries = false;
	#isAtEnd = false;

	/**
	 * Takes the next message. Gives undefined at the end of the stream, and if `isLast` is false also if the input does not hold all of
	 * the message.
	 */
	#next(input: ByteReader, isLast: boolean): FoundMessage | "end" | undefined {
		const start = input.position;
		const more = (): undefined => {
			input.position = start;
			return undefined;
		};
		const left = input.remaining;
		if (left === 0) return isLast ? "end" : undefined;
		if (left < 4) {
			if (!isLast) return more();
			throw invalid(`Corrupted message, only ${left} bytes available`);
		}
		let size = input.i32();
		if (size === 0) return "end";
		if (size < 0) {
			if (size !== CONTINUATION) throw ioError("Invalid IPC stream: negative continuation token");
			if (input.remaining < 4) {
				if (!isLast) return more();
				throw invalid(`Corrupted metadata length, only ${input.remaining} bytes available`);
			}
			size = input.i32();
			if (size === 0) return "end";
			if (size < 0) throw ioError("Invalid IPC message: negative metadata length");
		}
		if (input.remaining < size) {
			if (!isLast) return more();
			throw invalid(`Expected to read ${size} metadata bytes, but only read ${input.remaining}`);
		}
		const message = readMessage(input.take(size));
		if (input.remaining < message.bodyLength) {
			if (!isLast) return more();
			throw ioError(`Expected to be able to read ${message.bodyLength} bytes for message body, got ${input.remaining}`);
		}
		const body = input.take(message.bodyLength);
		checkMessage(message);
		return { message, body };
	}

	/** Reads what the columns are; undefined if there is not enough input for it. */
	open(input: ByteReader, isLast = true): ArrowSchema | undefined {
		if (this.#batches) return this.#batches.schema;
		const found = this.#next(input, isLast);
		if (!found) return undefined;
		if (found === "end") throw invalid("Tried reading schema message, was null or length 0");
		const schema = schemaOfMessage(found.message);
		this.#batches = new BatchReader(schema);
		return schema;
	}

	/** True if there is nothing behind what was read. */
	get isAtEnd(): boolean {
		return this.#isAtEnd;
	}

	/** Reads the next batch, before which {@link open} has to be called. */
	read(input: ByteReader, isLast = true): ArrowBatch | undefined {
		const batches = this.#batches!;
		if (this.#isAtEnd) return undefined;
		for (;;) {
			const found = this.#next(input, isLast);
			if (!found) return undefined;
			const { dictionaryCount } = batches;
			const missing = this.#hasDictionaries ? 0 : dictionaryCount - this.#dictionaries;
			if (found === "end") {
				if (missing > 0 && this.#dictionaries > 0) {
					throw invalid(`IPC stream ended without reading the expected number (${dictionaryCount}) of dictionaries`);
				}
				this.#isAtEnd = true;
				return undefined;
			}
			const { message, body } = found;
			if (missing > 0 && message.kind !== "dictionary") {
				throw invalid(`IPC stream did not have the expected number (${dictionaryCount}) of dictionaries at the start of the stream`);
			}
			if (message.kind !== "dictionary") {
				this.#hasDictionaries = true;
				return batches.readBatch(message, body);
			}
			this.#dictionaries++;
			// Later batches need it when the input holds other bytes.
			batches.readDictionary(message, body.slice());
		}
	}
}

const magic = "ARROW1";

/** Files, which are streams with a list of all messages at their end. */
export class ArrowFileReader {
	readonly #bytes: Uint8Array;
	readonly #footer: FileFooter;
	readonly #batches: BatchReader;
	#hasDictionaries = false;

	constructor(bytes: Uint8Array) {
		const { length } = bytes;
		const start = magic.length;
		if (length <= start * 2 + 4) throw invalid(`File is too small: ${length}`);
		for (let i = 0; i < start; i++) if (bytes[length - start + i] !== magic.charCodeAt(i)) throw invalid("Not an Arrow file");
		const size = new DataView(bytes.buffer, bytes.byteOffset + length - start - 4, 4).getInt32(0, true);
		if (size <= 0 || size > length - start * 2 - 4) throw invalid("File is smaller than indicated metadata size");
		const end = length - start - 4;
		this.#footer = readFooter(bytes.subarray(end - size, end));
		this.#bytes = bytes;
		this.#batches = new BatchReader(schemaOf(this.#footer.schema));
	}

	get schema(): ArrowSchema {
		return this.#batches.schema;
	}

	get batchCount(): number {
		return this.#footer.batches.length;
	}

	#message({ offset, metadataLength, bodyLength }: BlockPlace): FoundMessage {
		if (offset % 8 !== 0 || metadataLength % 8 !== 0 || bodyLength % 8 !== 0) throw invalid("Unaligned block in IPC file");
		if (metadataLength < 4) throw invalid("metadata_length should be at least 4");
		const metadata = this.#bytes.subarray(offset, offset + metadataLength);
		if (metadata.length < metadataLength) {
			throw invalid(`Expected to read ${metadataLength} metadata bytes but got ${metadata.length}`);
		}
		const view = new DataView(metadata.buffer, metadata.byteOffset, metadata.length);
		const place = `File offset: ${offset}, metadata length: ${metadataLength}`;
		let start = 4;
		let size = view.getInt32(0, true);
		if (size === CONTINUATION) {
			if (metadataLength < 8) throw invalid(`metadata length is missing. ${place}`);
			size = view.getInt32(4, true);
			start = 8;
			if (size < 0) throw ioError("Invalid IPC message: negative metadata length");
		} else if (size < 0) throw ioError("Invalid IPC stream: negative continuation token");
		if (size === 0) throw invalid("Unexpected empty message in IPC file format");
		if (size > metadataLength - start) throw invalid(`flatbuffer size ${size - (metadataLength - start)} invalid. ${place}`);
		const message = readMessage(metadata.subarray(start, start + size));
		const body = this.#bytes.subarray(offset + metadataLength, offset + metadataLength + message.bodyLength);
		if (body.length < message.bodyLength) {
			throw ioError(`Expected to be able to read ${message.bodyLength} bytes for message body, got ${body.length}`);
		}
		checkMessage(message);
		return { message, body };
	}

	/** The number of rows of a batch, for which its data need not be there. */
	rowsOf(number: number): number {
		return batchOf(this.#message(this.#footer.batches[number]!).message).length;
	}

	read(number: number): ArrowBatch {
		if (!this.#hasDictionaries) {
			for (const place of this.#footer.dictionaries) {
				const { message, body } = this.#message(place);
				if (this.#batches.readDictionary(message, body)) throw invalid("Unsupported dictionary replacement in IPC file");
			}
			this.#hasDictionaries = true;
		}
		const { message, body } = this.#message(this.#footer.batches[number]!);
		return this.#batches.readBatch(message, body);
	}
}
