/** Compression by Node.js, which is faster than ours and can work in other threads. Each function gives nothing if Node.js does not know the method. */
import { DbError } from "../errors.ts";
import { nodeModule } from "../node.ts";
import type { CompressionMethod } from "./methods.ts";

/** Below this size the call costs more than it saves. */
const WORTH_A_CALL = 1024;
const DEFAULT_LEVEL = 3;
const BROTLI_WINDOW_LOG = 24;
const ZSTD_WINDOW_LOG_MAX = 27;
/** A stream goes to another thread for each piece of its output, so the pieces should not be small. */
const OUTPUT_SIZE = 1 << 16;

export interface NodeOptions {
	readonly level?: number;
	readonly windowLog?: number;
	readonly windowLogMax?: number;
}

/** What the four methods need, for compression and for decompression. */
function parametersOf(method: CompressionMethod, { level = DEFAULT_LEVEL, windowLog, windowLogMax }: NodeOptions) {
	const constants = nodeModule("node:zlib")!.constants;
	if (method === "gzip" || method === "deflate") return { write: { level }, read: {} };
	if (method === "br") {
		const params = { [constants.BROTLI_PARAM_QUALITY]: level, [constants.BROTLI_PARAM_LGWIN]: BROTLI_WINDOW_LOG };
		return { write: { params }, read: {} };
	}
	const params: Record<number, number> = { [constants.ZSTD_c_compressionLevel]: level, [constants.ZSTD_c_checksumFlag]: 1 };
	if (windowLog) {
		params[constants.ZSTD_c_enableLongDistanceMatching] = 1;
		params[constants.ZSTD_c_windowLog] = windowLog;
	}
	return { write: { params }, read: { params: { [constants.ZSTD_d_windowLogMax]: windowLogMax || ZSTD_WINDOW_LOG_MAX } } };
}

/** The functions of the module for a method; older versions of Node.js have no zstd. */
function functionsOf(method: CompressionMethod) {
	const zlib = nodeModule("node:zlib");
	if (!zlib) return undefined;
	switch (method) {
		case "gzip":
			return { compress: zlib.gzipSync, decompress: zlib.gunzipSync, compressor: zlib.createGzip, decompressor: zlib.createGunzip };
		case "deflate":
			return { compress: zlib.deflateSync, decompress: zlib.inflateSync, compressor: zlib.createDeflate, decompressor: zlib.createInflate };
		case "br":
			return {
				compress: zlib.brotliCompressSync,
				decompress: zlib.brotliDecompressSync,
				compressor: zlib.createBrotliCompress,
				decompressor: zlib.createBrotliDecompress,
			};
		case "zstd":
			if (!zlib.zstdCompressSync) return undefined;
			return {
				compress: zlib.zstdCompressSync,
				decompress: zlib.zstdDecompressSync,
				compressor: zlib.createZstdCompress,
				decompressor: zlib.createZstdDecompress,
			};
		default:
			return undefined;
	}
}

type Zlib = typeof import("node:zlib");
type ZlibOptions = NonNullable<Parameters<Zlib["createGzip"]>[0]>;
export type NodeStream = ReturnType<Zlib["createGzip"]>;
type OnceInNode = (bytes: Uint8Array, options: ZlibOptions) => Uint8Array;

export function compressInNode(method: CompressionMethod, bytes: Uint8Array, options: NodeOptions): Uint8Array | undefined {
	// Our own way to write brotli does not make it shorter, so every size is worth it.
	if (bytes.length < WORTH_A_CALL && method !== "br") return undefined;
	const functions = functionsOf(method);
	return functions && (functions.compress as OnceInNode)(bytes, parametersOf(method, options).write);
}

/** Gives nothing also for damaged bytes and for ones with more behind the end, so that our own code says what is wrong with them. */
export function decompressInNode(method: CompressionMethod, bytes: Uint8Array, options: NodeOptions): Uint8Array | undefined {
	const functions = bytes.length < WORTH_A_CALL ? undefined : functionsOf(method);
	if (!functions) return undefined;
	try {
		const settings: ZlibOptions = { ...parametersOf(method, options).read, info: true };
		const { buffer, engine } = (functions.decompress as OnceInNode)(bytes, settings) as unknown as {
			buffer: Uint8Array;
			engine: NodeStream;
		};
		return engine.bytesWritten === bytes.length ? buffer : undefined;
	} catch {
		return undefined;
	}
}

export function nodeCompressor(method: CompressionMethod, options: NodeOptions): NodeStream | undefined {
	return functionsOf(method)?.compressor({ ...parametersOf(method, options).write, chunkSize: OUTPUT_SIZE }) as NodeStream | undefined;
}

export function nodeDecompressor(method: CompressionMethod, options: NodeOptions): NodeStream | undefined {
	return functionsOf(method)?.decompressor(parametersOf(method, options).read) as NodeStream | undefined;
}

const brotliError = () => new DbError("BROTLI_READ_FAILED", "brotli decode error");

/** The error of Proton for one of Node.js; nothing if Proton does not mind. */
function translate(error: Error & { code?: string }, method: CompressionMethod): Error | undefined {
	const isShort = error.code === "Z_BUF_ERROR";
	if (method === "br") return brotliError();
	if (method === "zstd") {
		if (isShort) return undefined;
		return new DbError("ZSTD_DECODER_FAILED", `Zstd stream encoding failed: error '${error.message}'; zstd version: 1.5.7`);
	}
	const reason = isShort ? "buffer error" : error.code === "Z_NEED_DICT" ? "need dictionary" : "data error";
	return new DbError("ZLIB_INFLATE_FAILED", `inflate failed: ${reason}`);
}

/**
 * Sends all bytes of a source through a stream of Node.js. The stream may end before the source does; then `goOn` gets the part that was not
 * used and what comes behind it.
 */
export async function* throughNode(
	stream: NodeStream,
	source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
	method: CompressionMethod,
	goOn: (rest: AsyncIterable<Uint8Array>) => AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array, void, void> {
	const output: Uint8Array[] = [];
	let failure: Error | undefined;
	let hasEnded = false;
	let wake = () => {};
	stream.on("data", (bytes: Uint8Array) => output.push(bytes));
	stream.on("end", () => {
		hasEnded = true;
		wake();
	});
	stream.on("error", (error) => {
		failure = error;
		hasEnded = true;
		wake();
	});
	const check = () => {
		const error = failure && translate(failure, method);
		if (error) throw error;
	};
	const chunks = Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : source[Symbol.iterator]();
	try {
		let size = 0;
		for (let next = await chunks.next(); !next.done; next = await chunks.next()) {
			const chunk = next.value;
			if (chunk.length === 0) continue;
			size += chunk.length;
			await new Promise<void>((resolve) => {
				wake = resolve;
				stream.write(chunk, () => resolve());
			});
			check();
			const unused = size - stream.bytesWritten;
			if (unused > 0) {
				await new Promise<void>((resolve) => {
					wake = resolve;
					if (hasEnded) resolve();
				});
				check();
				yield* output.splice(0);
				if (method === "br") throw brotliError();
				yield* goOn(rest(chunk.subarray(chunk.length - unused), chunks));
				return;
			}
			yield* output.splice(0);
		}
		await new Promise<void>((resolve) => {
			wake = resolve;
			if (hasEnded) resolve();
			else stream.end();
		});
		check();
		yield* output;
	} finally {
		stream.destroy();
		await chunks.return?.();
	}
}

async function* rest(first: Uint8Array, chunks: AsyncIterator<Uint8Array> | Iterator<Uint8Array>): AsyncGenerator<Uint8Array, void, void> {
	yield first;
	for (let next = await chunks.next(); !next.done; next = await chunks.next()) yield next.value;
}
