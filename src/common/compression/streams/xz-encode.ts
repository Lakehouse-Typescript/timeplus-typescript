/** Compression to xz. */
import { crc32 } from "../../hash/crc.ts";
import { type ByteTransform, joinBytes } from "../transform.ts";
import { DICTIONARY_BITS, Lzma2Encoder } from "./lzma-encode.ts";
import { CHECK_CRC64, FILTER_LZMA2, littleEndian, newCheck, writeSize, XZ_END_MAGIC, XZ_MAGIC } from "./xz-format.ts";

const flags = Uint8Array.of(0, CHECK_CRC64);

/** Fills up with zeros to a multiple of 4. */
const padded = (bytes: readonly number[]): Uint8Array => Uint8Array.from({ length: (bytes.length + 3) & ~3 }, (_, i) => bytes[i] ?? 0);

/** Bytes with the CRC-32 of them behind. */
const checked = (bytes: Uint8Array): Uint8Array => joinBytes([bytes, littleEndian(crc32(bytes))]);

/** The size of the header in words less 1, one filter, and its properties: the size of the dictionary, a power of 2. */
const blockHeader = checked(padded([2, 0, FILTER_LZMA2, 1, 2 * (DICTIONARY_BITS - 12), 0, 0, 0]));

export class XzCompressor implements ByteTransform {
	readonly #encoder: Lzma2Encoder;
	readonly #check = newCheck(CHECK_CRC64)!;
	#header: Uint8Array[] = [Uint8Array.from(XZ_MAGIC), checked(flags)];
	#size = 0;
	/** Bytes of the block without its header. */
	#packed = 0;

	constructor(level = 6) {
		this.#encoder = new Lzma2Encoder(level);
	}

	push(chunk: Uint8Array): Uint8Array {
		return joinBytes(this.#push(chunk));
	}

	#push(chunk: Uint8Array): Uint8Array[] {
		if (chunk.length === 0) return this.#start();
		// An empty text has no block at all.
		if (this.#size === 0) this.#header.push(blockHeader);
		this.#size += chunk.length;
		this.#check.update(chunk);
		return [...this.#start(), ...this.#counted(this.#encoder.push(chunk))];
	}

	#start(): Uint8Array[] {
		const header = this.#header;
		this.#header = [];
		return header;
	}

	#counted(chunks: Uint8Array[]): Uint8Array[] {
		for (const chunk of chunks) this.#packed += chunk.length;
		return chunks;
	}

	finish(): Uint8Array {
		const output = this.#start();
		const index = [0, 0];
		if (this.#size > 0) {
			output.push(...this.#counted(this.#encoder.finish()), new Uint8Array(-this.#packed & 3));
			const check = this.#check.finish();
			output.push(check);
			index[1] = 1;
			index.push(...writeSize(blockHeader.length + this.#packed + check.length), ...writeSize(this.#size));
		}
		const indexBytes = checked(padded(index));
		const end = joinBytes([littleEndian(indexBytes.length / 4 - 1), flags]);
		output.push(indexBytes, littleEndian(crc32(end)), end, Uint8Array.from(XZ_END_MAGIC));
		return joinBytes(output);
	}
}
