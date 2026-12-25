/**
 * Blocks of compressed data, as in the native protocol, in HTTP with `compress=1` and in the files of columns: a checksum of 16 bytes, the method
 * byte, the size of the block without the checksum, the size of the data, and the compressed data.
 */
import type { ByteWriter } from "../bytes.ts";
import { fail } from "../errors.ts";
import { cityHash128Into } from "../hash/city.ts";
import { BLOCK_HEADER_SIZE, type CompressionCodec, packBlock, packedBound, readBlockHeader, unpackBlock } from "./codec.ts";
import { codecOfMethod, defaultCodec } from "./factory.ts";
import { type ByteTransform, joinBytes, NO_BYTES, PendingInput } from "./transform.ts";

export const CHECKSUM_SIZE = 16;
const MAX_COMPRESSED = 0x40000000;
/** Data is cut into blocks of at most this size if nobody ends a block before. */
export const DEFAULT_BLOCK_SIZE = 1 << 20;
/** To look for a changed bit takes a hash for each bit, so it is done for small blocks only. */
const MAX_BIT_SEARCH = 1 << 13;

const HARDWARE =
	"This is most likely due to hardware failure. If you receive broken data over network and the error does not repeat every time, " +
	"this can be caused by bad RAM on network interface controller or bad controller itself or bad RAM on network switches or bad CPU on " +
	"network switches (look at the logs on related network switches; note that TCP checksums don't help) or bad RAM on host (look at dmesg or " +
	"kern.log for enormous amount of EDAC errors, ECC-related reports, Machine Check Exceptions, mcelog; note that ECC memory can fail if the " +
	"number of errors is huge) or bad CPU on host. If you read data from disk, this can be caused by disk bit rot. This exception protects " +
	"protonfrom data corruption due to hardware failures.";

const words = new Int32Array(4);

/** Writes the block of `source[start, end)` to `out`, which has room for it from `at` on, and gives its end. */
function writeBlock(codec: CompressionCodec, source: Uint8Array, start: number, end: number, out: Uint8Array, at: number): number {
	const stop = packBlock(codec, source, start, end, out, at + CHECKSUM_SIZE);
	cityHash128Into(out, at + CHECKSUM_SIZE, stop, words, 0);
	for (let i = 0; i < CHECKSUM_SIZE; i++) out[at + i] = words[i >> 2]! >> (8 * (i & 3));
	return stop;
}

/** Compresses `source[start, end)` to one block, which must not be empty. */
export function compressBlock(codec: CompressionCodec, source: Uint8Array, start = 0, end: number = source.length): Uint8Array {
	const out = new Uint8Array(CHECKSUM_SIZE + packedBound(codec, end - start));
	return out.subarray(0, writeBlock(codec, source, start, end, out, 0));
}

/** The same behind what `output` has already. */
export function appendCompressedBlock(output: ByteWriter, codec: CompressionCodec, source: Uint8Array, start: number, end: number): void {
	output.reserve(CHECKSUM_SIZE + packedBound(codec, end - start));
	output.length = writeBlock(codec, source, start, end, output.bytes, output.length);
}

function hexOf(sum: Int32Array): string {
	return [1, 0, 3, 2].map((i) => (sum[i]! >>> 0).toString(16).padStart(8, "0")).join("");
}

function checkSum(source: Uint8Array, at: number, end: number): void {
	const start = at + CHECKSUM_SIZE;
	cityHash128Into(source, start, end, words, 0);
	const fits = (): boolean => {
		for (let i = 0; i < CHECKSUM_SIZE; i++) if (source[at + i] !== ((words[i >> 2]! >> (8 * (i & 3))) & 255)) return false;
		return true;
	};
	if (fits()) return;
	const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
	const expected = Int32Array.from(words, (_, i) => view.getInt32(at + 4 * i, true));
	const different = words.reduce((bits, word, i) => bits + (word ^ expected[i]!).toString(2).replace(/[-0]/g, "").length, 0);
	const actual = hexOf(words);
	let where = "";
	const size = end - start;
	if (size < MAX_BIT_SEARCH) {
		const copy = source.slice(start, end);
		for (let bit = 0; bit < size * 8 && where === ""; bit++) {
			copy[bit >> 3]! ^= 1 << (bit & 7);
			cityHash128Into(copy, 0, size, words, 0);
			if (fits()) where = `in data block at byte ${bit >> 3}, bit ${bit & 7}`;
			copy[bit >> 3]! ^= 1 << (bit & 7);
		}
	}
	if (where === "" && different === 1) where = "in checksum";
	fail(
		"CHECKSUM_DOESNT_MATCH",
		`Checksum doesn't match: corrupted data. Reference: ${hexOf(expected)}. Actual: ${actual}. Size of compressed block: ${size}${
			where === "" ? "" : `. The mismatch is caused by single bit flip ${where}. ${HARDWARE}`
		}`,
	);
}

export interface BlockReadOptions {
	/** Do not look at the checksum. */
	readonly skipChecksum?: boolean;
	/** The method byte that all blocks must have. */
	readonly method?: number;
}

/** Size of the block that starts at `at` with its checksum, or undefined if not even its header is there. */
export function blockSize(source: Uint8Array, at: number, end: number = source.length): number | undefined {
	if (end - at < CHECKSUM_SIZE + BLOCK_HEADER_SIZE) return undefined;
	const { packed } = readBlockHeader(source, at + CHECKSUM_SIZE);
	if (packed > MAX_COMPRESSED) {
		fail("TOO_LARGE_SIZE_COMPRESSED", `Too large size_compressed_without_checksum: ${packed}. Most likely corrupted data.`);
	}
	if (packed < BLOCK_HEADER_SIZE) {
		fail(
			"CORRUPTED_DATA",
			`Can't decompress data: the compressed data size (${packed}, this should include header size) is less than the header size (${BLOCK_HEADER_SIZE})`,
		);
	}
	return CHECKSUM_SIZE + packed;
}

const hexByte = (byte: number): string => byte.toString(16).padStart(2, "0");

/** Decompresses the block at `at`, which must be there completely, to a new array. */
export function decompressBlock(source: Uint8Array, at = 0, options: BlockReadOptions = {}): Uint8Array {
	const header = at + CHECKSUM_SIZE;
	const { method, packed, size } = readBlockHeader(source, header);
	const codec = codecOfMethod(method);
	if (options.method !== undefined && options.method !== method) {
		fail(
			"CANNOT_DECOMPRESS",
			`Data compressed with different methods, given method byte 0x${hexByte(method)}, previous method byte 0x${hexByte(options.method)}`,
		);
	}
	if (!options.skipChecksum) checkSum(source, at, header + packed);
	const out = new Uint8Array(size);
	unpackBlock(codec, source, header, header + packed, out, 0, size);
	return out;
}

/** Size of the data in the block at `at`, whose checksum is right if somebody wants to know. */
export function checkedContentSize(source: Uint8Array, at: number, skipChecksum = false): number {
	const { packed, size } = readBlockHeader(source, at + CHECKSUM_SIZE);
	if (!skipChecksum) checkSum(source, at, at + CHECKSUM_SIZE + packed);
	return size;
}

/** Decompresses a block after {@link checkedContentSize} to a place in `out`, and gives the end of the data there. */
export function decompressBlockInto(source: Uint8Array, at: number, out: Uint8Array, outAt: number): number {
	const header = at + CHECKSUM_SIZE;
	const { method, packed, size } = readBlockHeader(source, header);
	unpackBlock(codecOfMethod(method), source, header, header + packed, out, outAt, outAt + size);
	return outAt + size;
}

/** Collects bytes and cuts them into compressed blocks. */
export class BlockCompressor implements ByteTransform {
	readonly #codec: CompressionCodec;
	readonly #buffer: Uint8Array;
	#used = 0;
	#written = 0;

	constructor(codec: CompressionCodec = defaultCodec, size = DEFAULT_BLOCK_SIZE) {
		this.#codec = codec;
		this.#buffer = new Uint8Array(size);
	}

	/** Number of bytes in the block that is not finished. */
	get pending(): number {
		return this.#used;
	}

	/** Number of compressed bytes that were given out, which is where the next block starts. */
	get compressedSize(): number {
		return this.#written;
	}

	push(chunk: Uint8Array): Uint8Array {
		const parts: Uint8Array[] = [];
		const room = this.#buffer.length;
		for (let at = 0; at < chunk.length; ) {
			if (this.#used === 0 && chunk.length - at >= room) {
				parts.push(this.#compress(chunk, at, at + room));
				at += room;
				continue;
			}
			const size = Math.min(chunk.length - at, room - this.#used);
			this.#buffer.set(chunk.subarray(at, at + size), this.#used);
			this.#used += size;
			at += size;
			if (this.#used === room) parts.push(this.flush());
		}
		return joinBytes(parts);
	}

	/** Ends the block, if there is anything in it. */
	flush(): Uint8Array {
		if (this.#used === 0) return NO_BYTES;
		const block = this.#compress(this.#buffer, 0, this.#used);
		this.#used = 0;
		return block;
	}

	finish(): Uint8Array {
		return this.flush();
	}

	#compress(source: Uint8Array, start: number, end: number): Uint8Array {
		const block = compressBlock(this.#codec, source, start, end);
		this.#written += block.length;
		return block;
	}
}

/** Reads compressed blocks that come in parts of any size. */
export class BlockDecompressor implements ByteTransform {
	readonly #input = new PendingInput();
	readonly #options: BlockReadOptions;

	constructor(options: BlockReadOptions = {}) {
		this.#options = options;
	}

	push(chunk: Uint8Array): Uint8Array {
		const input = this.#input;
		input.append(chunk);
		const parts: Uint8Array[] = [];
		for (;;) {
			const size = blockSize(input.bytes, input.start, input.end);
			if (size === undefined || size > input.size) break;
			parts.push(decompressBlock(input.bytes, input.start, this.#options));
			input.start += size;
		}
		return joinBytes(parts);
	}

	finish(): Uint8Array {
		const { size } = this.#input;
		if (size > 0)
			fail("CANNOT_READ_ALL_DATA", `Cannot read all data. Bytes read: ${size}. Bytes expected: ${CHECKSUM_SIZE + BLOCK_HEADER_SIZE}.`);
		return NO_BYTES;
	}
}
