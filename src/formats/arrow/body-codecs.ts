import { lz4Bound, lz4CompressInto, lz4Decode, transformAll } from "../../common/compression/index.ts";
import { Lz4FrameDecompressor } from "../../common/compression/streams/lz4-frame.ts";
import { zstdCompress, zstdDecompress } from "../../common/compression/zstd.ts";
import { zstdBound } from "../../common/compression/zstd-encode.ts";
import { ZstdError } from "../../common/compression/zstd-tables.ts";
import { xxHash32 } from "../../common/hash/xx.ts";
import { ArrowError } from "./errors.ts";
import type { BodyCodec } from "./messages.ts";

/** Compression of the buffers of Arrow, of which each is a frame of its own behind its size. */

const MAGIC = 0x184d2204;
/** Version 1, blocks that do not need one another. */
const FLAGS = 0x60;
const LINKED_FLAGS = 0x40;
/** Blocks have 256 KB. */
const BLOCK = 1 << 18;
const BLOCK_CODE = 5 << 4;
const HEADER = 7;
/** The size of a block that is not compressed has this bit. */
const STORED = 2 ** 31;

const ioError = (text: string): ArrowError => new ArrowError("IOError", text);

/** Frames without checksums, whose blocks go straight to where they belong. Gives undefined for all others. */
function plainFrame(bytes: Uint8Array, size: number): Uint8Array | undefined {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
	if (bytes.length < HEADER || view.getUint32(0, true) !== MAGIC) return undefined;
	if (bytes[4] !== FLAGS && bytes[4] !== LINKED_FLAGS) return undefined;
	const out = new Uint8Array(size);
	let at = 0;
	let position = HEADER;
	while (position + 4 <= bytes.length) {
		const word = view.getUint32(position, true);
		position += 4;
		if (word === 0) return position === bytes.length ? out.subarray(0, at) : undefined;
		const length = word % STORED;
		if (position + length > bytes.length) return undefined;
		if (word >= STORED) {
			if (at + length > size) return undefined;
			out.set(bytes.subarray(position, position + length), at);
			at += length;
		} else {
			at = lz4Decode(bytes, position, position + length, out, at, size, bytes[4] === FLAGS ? at : Math.max(0, at - 65_536));
			if (at < 0) return undefined;
		}
		position += length;
	}
	return undefined;
}

/** Where the first frame ends, or -1 if it does not end. */
function endOfFrame(bytes: Uint8Array): number {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
	if (bytes.length < HEADER) return -1;
	const flags = bytes[4]!;
	const [hasBlockChecksum, hasSize, hasChecksum, hasDictionary] = [flags & 16, flags & 8, flags & 4, flags & 1];
	let at = HEADER + (hasSize ? 8 : 0) + (hasDictionary ? 4 : 0);
	while (at + 4 <= bytes.length) {
		const word = view.getUint32(at, true);
		at += 4;
		if (word === 0) {
			const end = at + (hasChecksum ? 4 : 0);
			return end <= bytes.length ? end : -1;
		}
		at += (word % STORED) + (hasBlockChecksum ? 4 : 0);
	}
	return -1;
}

export function lz4FrameDecoded(bytes: Uint8Array, size: number): Uint8Array {
	let decoded = size <= 256 * bytes.length ? plainFrame(bytes, size) : undefined;
	if (decoded) return decoded;
	const end = endOfFrame(bytes);
	try {
		decoded = transformAll(new Lz4FrameDecompressor(), end < 0 ? bytes : bytes.subarray(0, end));
	} catch (error) {
		const name = /ERROR_\w+/.exec(error instanceof Error ? error.message : "")?.[0];
		throw ioError(`LZ4 decompress failed: ${name ?? "ERROR_GENERIC"}`);
	}
	if (decoded.length > size) throw ioError("Lz4 decompression buffer too small");
	if (end !== bytes.length) throw ioError(`Lz4 compressed input contains ${end < 0 ? "less" : "more"} than one frame`);
	return decoded;
}

export function zstdDecoded(bytes: Uint8Array, size: number): Uint8Array {
	const out = new Uint8Array(Math.min(size, 2 ** 32));
	let end: number;
	try {
		end = zstdDecompress(bytes, 0, bytes.length, out, 0, size);
	} catch (error) {
		throw ioError(`ZSTD decompression failed: ${error instanceof ZstdError ? error.message : "Data corruption detected"}`);
	}
	if (end !== size) throw ioError("Corrupt ZSTD compressed data.");
	return out;
}

function writeLz4Frame(bytes: Uint8Array, out: Uint8Array, start: number): number {
	const view = new DataView(out.buffer, out.byteOffset);
	view.setUint32(start, MAGIC, true);
	out[start + 4] = FLAGS;
	out[start + 5] = BLOCK_CODE;
	out[start + 6] = xxHash32(out, start + 4, start + 6) >>> 8;
	let at = start + HEADER;
	for (let from = 0; from < bytes.length; from += BLOCK) {
		const to = Math.min(bytes.length, from + BLOCK);
		const end = lz4CompressInto(bytes, from, to, out, at + 4);
		const size = to - from;
		if (end - at - 4 < size) {
			view.setUint32(at, end - at - 4, true);
			at = end;
		} else {
			view.setUint32(at, STORED + size, true);
			out.set(bytes.subarray(from, to), at + 4);
			at += 4 + size;
		}
	}
	view.setUint32(at, 0, true);
	return at + 4;
}

/** Compresses a buffer and puts its size before it. Empty buffers stay empty. */
export function packBuffer(codec: BodyCodec, bytes: Uint8Array): Uint8Array {
	if (codec === "none" || bytes.length === 0) return bytes;
	const blocks = Math.ceil(bytes.length / BLOCK);
	const room = codec === "zstd" ? zstdBound(bytes.length) : HEADER + 4 + (blocks - 1) * (BLOCK + 4) + lz4Bound(BLOCK) + 4;
	const out = new Uint8Array(8 + room);
	new DataView(out.buffer).setBigInt64(0, BigInt(bytes.length), true);
	const end = codec === "zstd" ? zstdCompress(bytes, 0, bytes.length, out, 8, 1) : writeLz4Frame(bytes, out, 8);
	return out.subarray(0, end);
}
