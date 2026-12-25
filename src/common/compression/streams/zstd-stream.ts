/** Frames of zstd as Proton reads them from files and requests. */
import { DbError } from "../../errors.ts";
import { type ByteTransform, NO_BYTES } from "../transform.ts";
import { ZstdDecompressor } from "../zstd-decode.ts";
import { ZstdError } from "../zstd-tables.ts";

/** Frames that look back further need `zstd_window_log_max`. */
const WINDOW_LOG_MAX = 27;

export class ZstdStreamDecompressor implements ByteTransform {
	readonly #frames: ZstdDecompressor;

	/** 0 stands for the usual limit. */
	constructor(windowLogMax = 0) {
		this.#frames = new ZstdDecompressor(windowLogMax || WINDOW_LOG_MAX);
	}

	push(chunk: Uint8Array): Uint8Array {
		try {
			return this.#frames.push(chunk);
		} catch (error) {
			if (!(error instanceof ZstdError)) throw error;
			throw new DbError("ZSTD_DECODER_FAILED", `Zstd stream encoding failed: error '${error.message}'; zstd version: 1.5.7`);
		}
	}

	/** A frame without an end is no error. */
	finish(): Uint8Array {
		return NO_BYTES;
	}
}
