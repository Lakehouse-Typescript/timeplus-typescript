/** The frame of xz: checks, numbers and errors. */
import { DbError } from "../../errors.ts";
import { crc32, crc64Update } from "../../hash/crc.ts";
import { digest, sha256 } from "../../hash/digest.ts";
import { joinBytes, NO_BYTES } from "../transform.ts";

export const XZ_MAGIC = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0];
export const XZ_END_MAGIC = [0x59, 0x5a];
export const FILTER_DELTA = 3;
export const FILTER_X86 = 4;
export const FILTER_LZMA2 = 0x21;
export const CHECK_CRC32 = 1;
export const CHECK_CRC64 = 4;
export const CHECK_SHA256 = 10;
/** Bytes of the check, by its number. */
export const checkSizes = [0, 4, 4, 4, 8, 8, 8, 16, 16, 16, 32, 32, 32, 64, 64, 64];

/** The version of the library in Proton. */
const VERSION = "5.3.1alpha";

export type XzFailure = "LZMA_BUF_ERROR" | "LZMA_FORMAT_ERROR" | "LZMA_DATA_ERROR" | "LZMA_OPTIONS_ERROR" | "LZMA_MEMLIMIT_ERROR";

export function xzFailed(reason: XzFailure): never {
	throw new DbError(
		"LZMA_STREAM_DECODER_FAILED",
		`lzma_stream_decoder failed: error code: error codeL ${reason}; lzma version: ${VERSION}`,
	);
}

/** The check of a block, as bytes. */
export interface Check {
	update(bytes: Uint8Array): void;
	finish(): Uint8Array;
}

/** Gives nothing for a check that is not known; such a check is skipped. */
export function newCheck(kind: number): Check | undefined {
	if (kind === CHECK_CRC32) {
		let sum = 0;
		return {
			update(bytes) {
				sum = crc32(bytes, 0, bytes.length, sum);
			},
			finish: () => littleEndian(sum),
		};
	}
	if (kind === CHECK_CRC64) {
		const state = Int32Array.of(-1, -1);
		return {
			update: (bytes) => crc64Update(bytes, 0, bytes.length, state, 0),
			finish: () => joinBytes([littleEndian(~state[0]!), littleEndian(~state[1]!)]),
		};
	}
	if (kind === CHECK_SHA256) {
		const parts: Uint8Array[] = [];
		return {
			update: (bytes) => parts.push(bytes),
			finish: () => digest(sha256, parts.length === 0 ? NO_BYTES : joinBytes(parts)),
		};
	}
	return undefined;
}

export const littleEndian = (value: number): Uint8Array => Uint8Array.of(value, value >> 8, value >> 16, value >> 24);

/** A number with 7 bits in each byte, the lowest first. */
export function writeSize(value: number): number[] {
	const bytes: number[] = [];
	for (; value >= 128; value = Math.floor(value / 128)) bytes.push((value % 128) + 128);
	bytes.push(value);
	return bytes;
}
