import type { ByteReader } from "../../common/bytes.ts";
import { snappyDecompress } from "../../common/compression/index.ts";
import { Inflater } from "../../common/compression/streams/inflate.ts";
import { ZstdStreamDecompressor } from "../../common/compression/streams/zstd-stream.ts";
import { type ByteTransform, joinBytes } from "../../common/compression/transform.ts";
import { crc32 } from "../../common/hash/crc.ts";
import { AvroDecoder } from "./decoder.ts";
import { avroError } from "./errors.ts";
import { type AvroNode, parseSchema } from "./schema.ts";

/** Files of Avro: a head with the schema, and blocks of values that can be compressed. */

export const MAGIC = Uint8Array.of(0x4f, 0x62, 0x6a, 1);
export const SYNC_SIZE = 16;

export type AvroCodec = "null" | "deflate" | "snappy" | "zstandard";

/** Decompresses as far as the data are right; an error shows when more values are wanted. */
function decompressFrom(transform: ByteTransform, bytes: Uint8Array): Uint8Array {
	const parts: Uint8Array[] = [];
	try {
		// Small pieces, so that little is lost if one is wrong.
		for (let at = 0; at < bytes.length; at += 4096) parts.push(transform.push(bytes.subarray(at, at + 4096)).slice());
		parts.push(transform.finish());
	} catch {
		// What is missing is found out by the reader.
	}
	return joinBytes(parts);
}

function snappyBlock(bytes: Uint8Array): Uint8Array {
	const size = bytes.length;
	if (size < 4) throw avroError(`Cannot read compressed data, expected at least 4 bytes, got ${size}`);
	let block: Uint8Array;
	try {
		block = snappyDecompress(bytes.subarray(0, size - 4));
	} catch {
		throw avroError("Snappy Compression reported an error when decompressing");
	}
	const expected = new DataView(bytes.buffer, bytes.byteOffset + size - 4, 4).getUint32(0);
	const computed = crc32(block);
	if (expected !== computed) {
		throw avroError(`Checksum did not match for Snappy compression: Expected: ${expected}, computed: ${computed}`);
	}
	return block;
}

const decompressors: Readonly<Record<AvroCodec, (bytes: Uint8Array) => Uint8Array>> = {
	null: (bytes) => bytes,
	deflate: (bytes) => decompressFrom(new Inflater("raw"), bytes),
	zstandard: (bytes) => decompressFrom(new ZstdStreamDecompressor(), bytes),
	snappy: snappyBlock,
};

export class AvroFileReader {
	readonly schema: AvroNode;
	/** Reads the values of the block. */
	readonly values = new AvroDecoder(new Uint8Array(0));
	readonly #input: ByteReader;
	/** Reads what is between the blocks. */
	readonly #frames: AvroDecoder;
	readonly #sync: Uint8Array;
	readonly #decompress: (bytes: Uint8Array) => Uint8Array;
	#left = 0;
	#isAtEnd = false;

	constructor(input: ByteReader) {
		this.#input = input;
		const frames = new AvroDecoder(input.bytes, input.position, input.end);
		this.#frames = frames;
		if (frames.take(4).some((byte, i) => byte !== MAGIC[i])) throw avroError("Invalid data file. Magic does not match: ");
		const facts = new Map<string, string>();
		for (let count = frames.items(); count !== 0; count = frames.items()) {
			for (let i = 0; i < count; i++) {
				const key = frames.string();
				facts.set(key, frames.string());
			}
		}
		const schema = facts.get("avro.schema");
		if (schema === undefined) throw avroError("No schema in metadata");
		this.schema = parseSchema(schema);
		const codec = facts.get("avro.codec") ?? "null";
		if (!Object.hasOwn(decompressors, codec)) throw avroError(`Unknown codec in data file: ${codec}`);
		this.#decompress = decompressors[codec as AvroCodec];
		this.#sync = frames.take(SYNC_SIZE).slice();
		input.position = frames.position;
	}

	/** Goes to the first block. */
	start(): void {
		this.#readBlock();
	}

	/** Goes to the next value, or says that there is none. */
	next(): boolean {
		while (this.#left === 0) {
			if (this.#isAtEnd) return false;
			if (this.#frames.take(SYNC_SIZE).some((byte, i) => byte !== this.#sync[i])) throw avroError("Sync mismatch");
			this.#readBlock();
		}
		this.#left--;
		return true;
	}

	/** Goes over the values that are left in the block, but not over more than `most`, and gives their number. */
	skip(most: number): number {
		const count = Math.min(this.#left, most);
		this.#left -= count;
		return count;
	}

	#readBlock(): void {
		const frames = this.#frames;
		if (frames.position >= frames.end) this.#isAtEnd = true;
		else {
			const count = frames.count();
			const size = frames.count();
			if (count < 0) throw avroError(`Invalid data file. Negative object count in block header: ${count}`);
			if (size < 0) throw avroError(`Invalid data file. Negative byte count in block header: ${size}`);
			this.#left = count;
			const { bytes, position, end } = frames;
			frames.position = Math.min(end, position + size);
			const isPlain = this.#decompress === decompressors.null;
			if (isPlain) this.values.feed(bytes, position, frames.position);
			else this.values.feed(this.#decompress(bytes.subarray(position, frames.position)));
		}
		this.#input.position = frames.position;
	}
}
