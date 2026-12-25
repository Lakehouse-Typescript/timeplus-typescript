import {
	compress,
	decompress,
	lz4Bound,
	lz4CompressInto,
	lz4Decode,
	snappyCompress,
	snappyDecompress,
} from "../../common/compression/index.ts";
import { zstdDecompress } from "../../common/compression/zstd.ts";
import { type ArrowError, parquetError } from "../arrow/errors.ts";
import { type Codec, codecs } from "./metadata.ts";

/** Compression of the pages of Parquet files. */

const corrupt = (name: string) => (): ArrowError => parquetError(`Corrupt ${name} compressed data.`);

const readBig = (bytes: Uint8Array, at: number): number =>
	((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;

/** Blocks with their sizes before them, as Hadoop writes them. Gives false if that is not what the bytes are. */
function hadoopLz4(source: Uint8Array, out: Uint8Array): boolean {
	let position = 0;
	let at = 0;
	while (source.length - position >= 8) {
		const size = readBig(source, position);
		const packed = readBig(source, position + 4);
		position += 8;
		if (source.length - position < packed || out.length - at < size) return false;
		if (lz4Decode(source, position, position + packed, out, at, out.length, at) !== at + size) return false;
		position += packed;
		at += size;
	}
	return position === source.length;
}

function lz4(source: Uint8Array, size: number, triesHadoop: boolean): Uint8Array {
	const out = new Uint8Array(size);
	if (triesHadoop && hadoopLz4(source, out)) return out;
	const end = lz4Decode(source, 0, source.length, out, 0, size, 0);
	if (end < 0) throw corrupt("Lz4")();
	return out.subarray(0, end);
}

function guard(run: () => Uint8Array, error: () => ArrowError): Uint8Array {
	try {
		return run();
	} catch {
		throw error();
	}
}

/** Decompresses a page that has `size` bytes. */
export function decompressPage(codec: number, source: Uint8Array, size: number): Uint8Array {
	if (codec === 0 || (source.length === 0 && size === 0)) return source;
	const page = decompressWith(codecs[codec], source, size);
	if (page.length !== size) throw parquetError(`Page didn't decompress to expected size, expected: ${size}, but got:${page.length}`);
	return page;
}

function decompressWith(name: Codec | undefined, source: Uint8Array, size: number): Uint8Array {
	switch (name) {
		case "SNAPPY":
			return guard(() => snappyDecompress(source), corrupt("snappy"));
		case "GZIP":
			return guard(
				() => decompress(source[0] === 0x1f ? "gzip" : "deflate", source),
				() => parquetError("GZipCodec failed: incorrect header check"),
			);
		case "BROTLI":
			return guard(() => decompress("br", source), corrupt("brotli"));
		case "ZSTD":
			return guard(
				() => {
					const out = new Uint8Array(size);
					return out.subarray(0, zstdDecompress(source, 0, source.length, out, 0, size));
				},
				() => parquetError("ZSTD decompression failed: Data corruption detected"),
			);
		case "LZ4":
			return lz4(source, size, true);
		case "LZ4_RAW":
			return lz4(source, size, false);
		default:
			throw parquetError(`Codec type ${name?.toLowerCase() ?? "unknown"} not supported in Parquet format`);
	}
}

/** Compresses a page. */
export function compressPage(codec: Codec, source: Uint8Array): Uint8Array {
	switch (codec) {
		case "SNAPPY":
			return snappyCompress(source);
		case "LZ4_RAW": {
			const out = new Uint8Array(lz4Bound(source.length));
			return out.subarray(0, lz4CompressInto(source, 0, source.length, out, 0));
		}
		case "GZIP":
			return compress("gzip", source, { level: 6 });
		case "BROTLI":
			return compress("br", source, { level: 1 });
		case "ZSTD":
			return compress("zstd", source, { level: 1 });
		default:
			return source;
	}
}
