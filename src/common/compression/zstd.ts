/** Zstandard in one call, by Node.js where it is there. */
import { nodeModule } from "../node.ts";
import { zstdBound, zstdCompressInto } from "./zstd-encode.ts";
import { readZstdHeader, zstdDecompressInto } from "./zstd-decode.ts";

/** Below this size the call into Node.js costs more than it saves. */
const WORTH_A_CALL = 2048;
/** The levels that the compressor in TypeScript knows; higher ones are the same as the last. */
const OWN_LEVELS = 6;

/** Compresses `source[start, end)` to `out` from `at`, which has {@link zstdBound} bytes. Gives the end of the output. */
export function zstdCompress(
	source: Uint8Array,
	start: number,
	end: number,
	out: Uint8Array,
	at: number,
	level = 1,
	windowLog = 0,
): number {
	const zlib = end - start >= WORTH_A_CALL ? nodeModule("node:zlib") : undefined;
	if (!zlib?.zstdCompressSync) return zstdCompressInto(source, start, end, out, at, Math.min(level, OWN_LEVELS));
	const { constants } = zlib;
	const params: Record<number, number> = { [constants.ZSTD_c_compressionLevel]: level };
	if (windowLog > 0) {
		params[constants.ZSTD_c_enableLongDistanceMatching] = 1;
		params[constants.ZSTD_c_windowLog] = windowLog;
	}
	const packed = zlib.zstdCompressSync(source.subarray(start, end), { params, chunkSize: zstdBound(end - start) + 64 });
	out.set(packed, at);
	return at + packed.length;
}

/** Decompresses all frames of `source[start, end)` to `out[at, limit)` and gives the end of the output. Throws a `ZstdError` for bad data. */
export function zstdDecompress(source: Uint8Array, start: number, end: number, out: Uint8Array, at: number, limit: number): number {
	const zlib = limit - at >= WORTH_A_CALL ? nodeModule("node:zlib") : undefined;
	if (zlib?.zstdDecompressSync && oneFrame(source, start, end)) {
		try {
			const bytes = zlib.zstdDecompressSync(source.subarray(start, end), {
				chunkSize: Math.max(limit - at, 64),
				maxOutputLength: limit - at,
			});
			out.set(bytes, at);
			return at + bytes.length;
		} catch {
			// Fails again below, with the name of the error.
		}
	}
	return zstdDecompressInto(source, start, end, out, at, limit);
}

/** Node.js takes memory for the whole window of a frame, so frames that claim a large one are left to our own code. */
function oneFrame(source: Uint8Array, start: number, end: number): boolean {
	const header = readZstdHeader(source, start, end);
	return header !== undefined && header.skip === undefined && header.window <= 1 << 27;
}
