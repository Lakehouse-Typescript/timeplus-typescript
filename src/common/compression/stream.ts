/** Compression and decompression of whole streams, for files, requests and formats. */
import { DbError } from "../errors.ts";
import type { CompressionMethod } from "./methods.ts";
import { compressInNode, decompressInNode, nodeCompressor, nodeDecompressor, throughNode } from "./node-zlib.ts";
import { HadoopSnappyDecompressor } from "./snappy.ts";
import { BrotliDecompressor } from "./streams/brotli-decode.ts";
import { BrotliWriter } from "./streams/brotli-encode.ts";
import { Bzip2Decompressor } from "./streams/bzip2-decode.ts";
import { Bzip2Compressor } from "./streams/bzip2-encode.ts";
import { Deflater } from "./streams/deflate.ts";
import { Inflater } from "./streams/inflate.ts";
import { Lz4FrameCompressor, Lz4FrameDecompressor } from "./streams/lz4-frame.ts";
import { XzDecompressor } from "./streams/xz-decode.ts";
import { XzCompressor } from "./streams/xz-encode.ts";
import { ZstdStreamDecompressor } from "./streams/zstd-stream.ts";
import { type ByteTransform, transformAll } from "./transform.ts";
import { ZstdCompressor } from "./zstd-encode.ts";

export interface CompressionOptions {
	/** Proton uses 3 if nothing is said. */
	readonly level?: number;
	/** The logarithm of how far zstd looks back; 0 leaves it to the level. */
	readonly windowLog?: number;
}

export interface DecompressionOptions {
	/** The logarithm of how far frames of zstd may look back; 0 means 27. */
	readonly windowLogMax?: number;
}

export const DEFAULT_COMPRESSION_LEVEL = 3;

/** The levels of zstd that are written in TypeScript; higher ones are the same as the last. */
const OWN_ZSTD_LEVELS = 6;

function unsupported(): never {
	throw new DbError("NOT_IMPLEMENTED", "Unsupported compression method");
}

const unchanged = (): ByteTransform => ({ push: (chunk) => chunk, finish: () => new Uint8Array(0) });

const compressors: Readonly<Record<CompressionMethod, (level: number) => ByteTransform>> = {
	none: unchanged,
	gzip: (level) => new Deflater("gzip", level),
	deflate: (level) => new Deflater("zlib", level),
	br: () => new BrotliWriter(),
	xz: (level) => new XzCompressor(level),
	zstd: (level) => new ZstdCompressor(Math.min(level, OWN_ZSTD_LEVELS)),
	lz4: (level) => new Lz4FrameCompressor(level),
	bz2: (level) => new Bzip2Compressor(level),
	snappy: unsupported,
};

const decompressors: Readonly<Record<CompressionMethod, (options: DecompressionOptions) => ByteTransform>> = {
	none: unchanged,
	gzip: () => new Inflater("gzip"),
	deflate: () => new Inflater("zlib"),
	br: () => new BrotliDecompressor(),
	xz: () => new XzDecompressor(),
	zstd: ({ windowLogMax }) => new ZstdStreamDecompressor(windowLogMax),
	lz4: () => new Lz4FrameDecompressor(),
	bz2: () => new Bzip2Decompressor(),
	snappy: () => new HadoopSnappyDecompressor(),
};

/** Compresses bytes that come in parts, at once and without Node.js. Brotli is only written, not made shorter. */
export function newCompressor(method: CompressionMethod, { level = DEFAULT_COMPRESSION_LEVEL }: CompressionOptions = {}): ByteTransform {
	return compressors[method](level);
}

/** Decompresses bytes that come in parts, at once and without Node.js. */
export function newDecompressor(method: CompressionMethod, options: DecompressionOptions = {}): ByteTransform {
	return decompressors[method](options);
}

/** Compresses all bytes at once. */
export function compress(method: CompressionMethod, bytes: Uint8Array, options: CompressionOptions = {}): Uint8Array {
	return compressInNode(method, bytes, options) ?? transformAll(newCompressor(method, options), bytes);
}

/** Decompresses all bytes at once. */
export function decompress(method: CompressionMethod, bytes: Uint8Array, options: DecompressionOptions = {}): Uint8Array {
	return decompressInNode(method, bytes, options) ?? transformAll(newDecompressor(method, options), bytes);
}

export type ByteSource = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

/** Compresses a stream. Node.js does it in other threads if it knows the method. */
export function compressStream(
	method: CompressionMethod,
	source: ByteSource,
	options: CompressionOptions = {},
): AsyncGenerator<Uint8Array, void, void> {
	const goOn = (rest: ByteSource) => through(newCompressor(method, options), rest);
	const stream = nodeCompressor(method, options);
	return stream ? throughNode(stream, source, method, goOn) : goOn(source);
}

/** Decompresses a stream. Node.js does it in other threads if it knows the method. */
export function decompressStream(
	method: CompressionMethod,
	source: ByteSource,
	options: DecompressionOptions = {},
): AsyncGenerator<Uint8Array, void, void> {
	const goOn = (rest: ByteSource) => through(newDecompressor(method, options), rest);
	const stream = nodeDecompressor(method, options);
	return stream ? throughNode(stream, source, method, goOn) : goOn(source);
}

async function* through(transform: ByteTransform, source: ByteSource): AsyncGenerator<Uint8Array, void, void> {
	for await (const chunk of source) {
		const bytes = transform.push(chunk);
		if (bytes.length > 0) yield bytes;
	}
	const rest = transform.finish();
	if (rest.length > 0) yield rest;
}
