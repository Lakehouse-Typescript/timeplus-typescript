/** The codecs that work on any bytes, and the one that leaves them as they are. */
import type { Expression } from "../../parser/ast.ts";
import { fail } from "../errors.ts";
import { type CodecFamily, type CompressionCodec, call, identifier, numberArgument, wholeNumber } from "./codec.ts";
import { lz4Bound, lz4CompressHighInto, lz4CompressInto, lz4DecompressInto } from "./lz4.ts";
import { zstdCompress, zstdDecompress } from "./zstd.ts";
import { zstdBound } from "./zstd-encode.ts";
import { ZstdError } from "./zstd-tables.ts";

const NONE = 0x02;
const LZ4 = 0x82;
const ZSTD = 0x90;

function noArguments(name: string, args: readonly Expression[] | undefined): void {
	if (args) fail("DATA_TYPE_CANNOT_HAVE_ARGUMENTS", `Compression codec ${name} cannot have arguments`);
}

const noneCodec: CompressionCodec = {
	method: NONE,
	description: [identifier("NONE")],
	compresses: false,
	generic: false,
	bound: (size) => size,
	compress(source, start, end, out, at) {
		out.set(source.subarray(start, end), at);
		return at + end - start;
	},
	decompress(source, start, end, out, at, limit) {
		if (end - start < limit - at) fail("CANNOT_DECOMPRESS", "Cannot decompress");
		out.set(source.subarray(start, start + limit - at), at);
	},
};

function readLz4(source: Uint8Array, start: number, end: number, out: Uint8Array, at: number, limit: number): void {
	if (!lz4DecompressInto(source, start, end, out, at, limit)) fail("CANNOT_DECOMPRESS", "Cannot decompress");
}

export const lz4Codec: CompressionCodec = {
	method: LZ4,
	description: [identifier("LZ4")],
	compresses: true,
	generic: true,
	bound: lz4Bound,
	compress: lz4CompressInto,
	decompress: readLz4,
};

function lz4HighCodec(level: number): CompressionCodec {
	return {
		...lz4Codec,
		description: [call("LZ4HC", wholeNumber(level))],
		compress: (source, start, end, out, at) => lz4CompressHighInto(source, start, end, out, at, level),
	};
}

export function zstdCodec(level: number, windowLog?: number): CompressionCodec {
	return {
		method: ZSTD,
		description: [windowLog === undefined ? call("ZSTD", wholeNumber(level)) : call("ZSTD", wholeNumber(level), wholeNumber(windowLog))],
		compresses: true,
		generic: true,
		bound: zstdBound,
		compress: (source, start, end, out, at) => zstdCompress(source, start, end, out, at, level, windowLog),
		decompress(source, start, end, out, at, limit) {
			try {
				zstdDecompress(source, start, end, out, at, limit);
			} catch (error) {
				if (error instanceof ZstdError) fail("CANNOT_DECOMPRESS", `Cannot ZSTD_decompress: ${error.message}`);
				throw error;
			}
		},
	};
}

export const none: CodecFamily = {
	name: "NONE",
	method: NONE,
	make(args) {
		noArguments("NONE", args);
		return noneCodec;
	},
};

export const lz4: CodecFamily = {
	name: "LZ4",
	method: LZ4,
	make(args) {
		noArguments("LZ4", args);
		return lz4Codec;
	},
};

export const lz4High: CodecFamily = {
	name: "LZ4HC",
	make(args) {
		if (!args || args.length === 0) return lz4HighCodec(0);
		if (args.length > 1) fail("ILLEGAL_SYNTAX_FOR_CODEC_TYPE", `LZ4HC codec must have 1 parameter, given ${args.length}`);
		return lz4HighCodec(numberArgument(args[0]!, "LZ4HC codec"));
	},
};

const MAX_LEVEL = 22;
const MIN_WINDOW = 10;
const MAX_WINDOW = 31;

export const zstd: CodecFamily = {
	name: "ZSTD",
	method: ZSTD,
	make(args) {
		if (!args || args.length === 0) return zstdCodec(1);
		if (args.length > 2) fail("ILLEGAL_SYNTAX_FOR_CODEC_TYPE", `ZSTD codec must have 1 or 2 parameters, given ${args.length}`);
		const level = numberArgument(args[0]!, "ZSTD codec");
		if (level > MAX_LEVEL) fail("ILLEGAL_CODEC_PARAMETER", `ZSTD codec can't have level more than ${MAX_LEVEL}, given ${level}`);
		if (args.length === 1) return zstdCodec(level);
		const window = numberArgument(args[1]!, "ZSTD codec second");
		// 0 leaves the choice to the library.
		if (window !== 0 && (window > MAX_WINDOW || window < MIN_WINDOW)) {
			fail(
				"ILLEGAL_CODEC_PARAMETER",
				`ZSTD codec can't have window log more than ${MAX_WINDOW} and lower than ${MIN_WINDOW}, given ${window}`,
			);
		}
		return zstdCodec(level, window);
	},
};
