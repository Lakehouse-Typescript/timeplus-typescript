import type { Expression, LiteralValue } from "../../parser/ast.ts";
import type { DataType } from "../../types/index.ts";
import { fail } from "../errors.ts";

/** A way to pack blocks of data, as in `CODEC(Delta(4), ZSTD(3))`. */
export interface CompressionCodec {
	/** The byte that stands in front of a block and says how to read it. */
	readonly method: number;
	/** The codec as it is written in SQL with all its arguments; two of them for `Multiple`. */
	readonly description: readonly Expression[];
	/** What the codec depends on besides its description, such as the size of the values. */
	readonly detail?: number | string;
	/** False for codecs that only prepare data for others, such as `Delta`. */
	readonly compresses: boolean;
	/** True for codecs that work on any bytes, such as `LZ4`. */
	readonly generic: boolean;
	readonly encrypts?: boolean;
	readonly experimental?: boolean;
	/** The most bytes that `compress` writes for so many bytes. */
	bound(size: number): number;
	/** Writes `source[start, end)` to `out` from `at`, and gives the end of the output. */
	compress(source: Uint8Array, start: number, end: number, out: Uint8Array, at: number): number;
	/** Reads `source[start, end)`, which must give exactly the bytes `out[at, limit)`. */
	decompress(source: Uint8Array, start: number, end: number, out: Uint8Array, at: number, limit: number): void;
}

/** A codec by its name. */
export interface CodecFamily {
	readonly name: string;
	/** Missing if the blocks are read by another family. */
	readonly method?: number;
	/** `args` is undefined if there were no brackets. The type is that of the values if it is known. */
	make(args: readonly Expression[] | undefined, type: DataType | undefined): CompressionCodec;
}

/** Method byte, size of the compressed block with this header, and size of the data. */
export const BLOCK_HEADER_SIZE = 9;

export function identifier(name: string): Expression {
	return { kind: "identifier", parts: [name] };
}

export function call(name: string, ...args: LiteralValue[]): Expression {
	return { kind: "function", name, args: args.map((value) => ({ kind: "literal", value })) };
}

export function wholeNumber(value: number): LiteralValue {
	return { type: "uint64", value: BigInt(value) };
}

/** The whole number that an argument has to be. */
export function numberArgument(argument: Expression, name: string): number {
	if (argument.kind !== "literal") fail("ILLEGAL_CODEC_PARAMETER", `${name} argument must be integer`);
	const { value } = argument;
	return value.type === "uint64" ? Number(value.value) : fail("BAD_GET", `Bad get: has ${value.type}, requested UInt64`);
}

/** The method byte and the sizes of a block that starts at `at`. */
export function readBlockHeader(source: Uint8Array, at: number): { method: number; packed: number; size: number } {
	const packed = readSize(source, at + 1);
	const size = readSize(source, at + 5);
	if (packed === 0) fail("CORRUPTED_DATA", "Can't decompress data: header is corrupt with compressed block size 0");
	if (size === 0) fail("CORRUPTED_DATA", "Can't decompress data: header is corrupt with decompressed block size 0");
	return { method: source[at]!, packed, size };
}

function readSize(source: Uint8Array, at: number): number {
	return (source[at]! | (source[at + 1]! << 8) | (source[at + 2]! << 16) | (source[at + 3]! << 24)) >>> 0;
}

function writeSize(out: Uint8Array, at: number, size: number): void {
	out[at] = size;
	out[at + 1] = size >>> 8;
	out[at + 2] = size >>> 16;
	out[at + 3] = size >>> 24;
}

/** The most bytes that {@link packBlock} writes. */
export function packedBound(codec: CompressionCodec, size: number): number {
	return BLOCK_HEADER_SIZE + codec.bound(size);
}

/** Compresses `source[start, end)` with a header in front, and gives the end of the output. */
export function packBlock(codec: CompressionCodec, source: Uint8Array, start: number, end: number, out: Uint8Array, at: number): number {
	const stop = codec.compress(source, start, end, out, at + BLOCK_HEADER_SIZE);
	out[at] = codec.method;
	writeSize(out, at + 1, stop - at);
	writeSize(out, at + 5, end - start);
	return stop;
}

/** Reads a block with its header into `out[at, limit)`. */
export function unpackBlock(
	codec: CompressionCodec,
	source: Uint8Array,
	start: number,
	end: number,
	out: Uint8Array,
	at: number,
	limit: number,
): void {
	if (end - start < BLOCK_HEADER_SIZE) {
		fail(
			"CORRUPTED_DATA",
			`Can't decompress data: the compressed data size (${end - start}, this should include header size) is less than the header size (${BLOCK_HEADER_SIZE})`,
		);
	}
	if (source[start] !== codec.method) {
		fail("CANNOT_DECOMPRESS", `Can't decompress data with codec byte ${source[start]} using codec with byte ${codec.method}`);
	}
	codec.decompress(source, start + BLOCK_HEADER_SIZE, end, out, at, limit);
}
