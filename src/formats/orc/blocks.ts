import { lz4Decode, snappyDecompress } from "../../common/compression/index.ts";
import { Inflater } from "../../common/compression/streams/inflate.ts";
import { zstdDecompress } from "../../common/compression/zstd.ts";
import { ArrowError, parquetError } from "../arrow/errors.ts";
import { lzoDecompress } from "./lzo.ts";

/** The compressed blocks of which the streams of ORC files consist. */

export const codecs = ["none", "zlib", "snappy", "lzo", "lz4", "zstd"] as const;
export type OrcCodec = (typeof codecs)[number];

/** What the ORC library complains about in files. */
export const parseError: (text: string) => ArrowError = parquetError;

/** What it does not foresee in them. */
const logicError = (text: string): ArrowError => new ArrowError("Unknown error", text);

/** How the library calls a part of a file. */
export const nameOfPart = (codec: OrcCodec, start: number, length: number): string => {
	const name = `ArrowInputFile from ${start} for ${length}`;
	return codec === "none" ? name : `${codec}(${name})`;
};

/** Before each block are its size and, in the lowest bit, whether it is there as it was. */
export const BLOCK_HEADER = 3;

/** More than any block has, since its size takes 23 bits. */
const LARGEST_BLOCK = 1 << 26;

/** Bytes behind the end of what is unpacked, so that whole words can be read at each place. */
export const PADDING = 8;

function inflate(source: Uint8Array): Uint8Array {
	const inflater = new Inflater("raw");
	try {
		const bytes = inflater.push(source).slice();
		inflater.finish();
		return bytes;
	} catch {
		throw logicError("Data error in ZlibDecompressionStream::NextDecompress");
	}
}

/** Decompresses one block to `out` and gives its size. */
function unpackBlock(codec: OrcCodec, source: Uint8Array, out: Uint8Array): number {
	switch (codec) {
		case "zlib": {
			const bytes = inflate(source);
			if (bytes.length > out.length) throw logicError("Buffer error in ZlibDecompressionStream::NextDecompress");
			out.set(bytes);
			return bytes.length;
		}
		case "snappy": {
			let bytes: Uint8Array;
			try {
				bytes = snappyDecompress(source);
			} catch {
				throw parseError("SnappyDecompressionStream choked on corrupt input");
			}
			if (bytes.length > out.length) throw logicError("Snappy length exceeds block size");
			out.set(bytes);
			return bytes.length;
		}
		case "lz4": {
			const size = lz4Decode(source, 0, source.length, out, 0, out.length, 0);
			if (size < 0) throw parseError("lz4 - failed to decompress");
			return size;
		}
		case "lzo": {
			const size = lzoDecompress(source, out);
			if (size < 0) throw parseError("lzo - failed to decompress");
			return size;
		}
		default:
			try {
				return zstdDecompress(source, 0, source.length, out, 0, out.length);
			} catch {
				throw parseError("zstd - failed to decompress");
			}
	}
}

/**
 * Unpacks a stream. There are {@link PADDING} bytes more behind the end than those that are given. A stream that ends within a block is an
 * error only for those who need the rest.
 */
export function unpackStream(source: Uint8Array, codec: OrcCodec, blockSize: number): Uint8Array {
	if (codec === "none") {
		const bytes = new Uint8Array(source.length + PADDING);
		bytes.set(source);
		return bytes.subarray(0, source.length);
	}
	const { length } = source;
	let out = new Uint8Array(Math.min(blockSize, length * 4 + 64) + PADDING);
	let size = 0;
	const reserve = (more: number): void => {
		if (size + more + PADDING <= out.length) return;
		const grown = new Uint8Array(Math.max(size + more + PADDING, Math.min(out.length * 2, out.length + (1 << 26))));
		grown.set(out.subarray(0, size));
		out = grown;
	};
	for (let at = 0; at < length; ) {
		if (at + BLOCK_HEADER > length) throw parseError("Read past EOF in DecompressionStream::readBuffer");
		const header = source[at]! | (source[at + 1]! << 8) | (source[at + 2]! << 16);
		at += BLOCK_HEADER;
		const packed = header >> 1;
		const isOriginal = (header & 1) === 1;
		if (at + packed > length && !isOriginal) throw parseError("Read past EOF in DecompressionStream::readBuffer");
		const block = source.subarray(at, Math.min(at + packed, length));
		at += packed;
		if (isOriginal) {
			reserve(block.length);
			out.set(block, size);
			size += block.length;
		} else {
			reserve(Math.min(blockSize, LARGEST_BLOCK));
			size += unpackBlock(codec, block, out.subarray(size, size + blockSize));
		}
	}
	return out.subarray(0, size);
}
