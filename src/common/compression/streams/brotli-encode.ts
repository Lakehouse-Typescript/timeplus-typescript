/** Writes brotli without making the text any shorter, for the places that have no real compressor of it. */
import { type ByteTransform, NO_BYTES } from "../transform.ts";

const BLOCK = 1 << 16;

export class BrotliWriter implements ByteTransform {
	/** The first bit of the stream says that the window has 64 KB. */
	#lead = 1;

	push(chunk: Uint8Array): Uint8Array {
		if (chunk.length === 0) return NO_BYTES;
		const blocks = Math.ceil(chunk.length / BLOCK);
		const out = new Uint8Array(chunk.length + 3 * blocks);
		let at = 0;
		for (let start = 0; start < chunk.length; start += BLOCK) {
			const size = Math.min(BLOCK, chunk.length - start);
			// It is not the last block, its size has 16 bits, and it is not compressed.
			const header = (((size - 1) << 3) | (1 << 19)) << this.#lead;
			this.#lead = 0;
			out.set([header, header >> 8, header >> 16], at);
			out.set(chunk.subarray(start, start + size), at + 3);
			at += 3 + size;
		}
		return out;
	}

	/** An empty last block. */
	finish(): Uint8Array {
		return Uint8Array.of(3 << this.#lead);
	}
}
