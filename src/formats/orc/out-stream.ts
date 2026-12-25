import { ByteWriter } from "../../common/bytes.ts";
import { compress, lz4Bound, lz4CompressInto, snappyCompress } from "../../common/compression/index.ts";
import { zstdCompress } from "../../common/compression/zstd.ts";
import { zstdBound } from "../../common/compression/zstd-encode.ts";
import { BLOCK_HEADER, type OrcCodec } from "./blocks.ts";
import { type Fields, writeMessage } from "./messages.ts";

/** Bytes before they are compressed. */
export const BLOCK_SIZE = 1 << 16;

/** Compresses a block, or gives undefined if it does not become smaller. */
function packBlock(codec: OrcCodec, block: Uint8Array): Uint8Array | undefined {
	let packed: Uint8Array;
	if (codec === "snappy") packed = snappyCompress(block);
	else if (codec === "zlib") {
		// The header and the checksum of zlib are not wanted.
		packed = compress("deflate", block, { level: 2 }).subarray(2, -4);
	} else if (codec === "lz4") {
		packed = new Uint8Array(lz4Bound(block.length));
		packed = packed.subarray(0, lz4CompressInto(block, 0, block.length, packed, 0));
	} else {
		packed = new Uint8Array(zstdBound(block.length));
		packed = packed.subarray(0, zstdCompress(block, 0, block.length, packed, 0, 1));
	}
	return packed.length < block.length ? packed : undefined;
}

/** Collects the bytes of a stream and compresses them in blocks. */
export class OutStream {
	readonly #codec: OrcCodec;
	/** The current block, or all bytes if they are not compressed. */
	readonly #raw = new ByteWriter(256);
	readonly #packed = new ByteWriter(0);

	constructor(codec: OrcCodec) {
		this.#codec = codec;
	}

	/** Adds `bytes[start, end)`. */
	write(bytes: Uint8Array, start = 0, end: number = bytes.length): void {
		const raw = this.#raw;
		if (this.#codec === "none") {
			raw.reserve(end - start);
			copy(bytes, start, end, raw);
			return;
		}
		let at = start;
		while (at < end) {
			// A full block waits for the next byte, since places in it are written down as such.
			if (raw.length === BLOCK_SIZE) this.#pack();
			const stop = Math.min(end, at + BLOCK_SIZE - raw.length);
			raw.reserve(stop - at);
			copy(bytes, at, stop, raw);
			at = stop;
		}
	}

	#pack(): void {
		const raw = this.#raw;
		const packed = this.#packed;
		const block = raw.view();
		const bytes = packBlock(this.#codec, block);
		const size = bytes ? bytes.length : block.length;
		packed.reserve(BLOCK_HEADER + size);
		const header = size * 2 + (bytes ? 0 : 1);
		packed.u8(header & 255);
		packed.u8((header >> 8) & 255);
		packed.u8(header >> 16);
		packed.append(bytes ?? block);
		raw.clear();
	}

	/** Adds where the stream is now: the start of the block and the place in it, or the place in all bytes. */
	addPosition(positions: number[]): void {
		if (this.#codec !== "none") positions.push(this.#packed.length);
		positions.push(this.#raw.length);
	}

	/** The size as far as it is known. */
	get size(): number {
		return this.#codec === "none" ? Math.ceil(this.#raw.length / BLOCK_SIZE) * BLOCK_SIZE : this.#packed.length;
	}

	/** Moves all bytes to `output`, gives their number, and starts again. */
	flush(output: ByteWriter): number {
		if (this.#codec !== "none" && this.#raw.length > 0) this.#pack();
		const from = this.#codec === "none" ? this.#raw : this.#packed;
		const size = from.length;
		output.append(from.view());
		from.clear();
		return size;
	}
}

function copy(bytes: Uint8Array, start: number, end: number, to: ByteWriter): void {
	const size = end - start;
	const out = to.bytes;
	let at = to.length;
	if (size > 48) out.set(start === 0 && end === bytes.length ? bytes : bytes.subarray(start, end), at);
	else for (let i = start; i < end; i++) out[at++] = bytes[i]!;
	to.length += size;
}

/** Writes a message as a stream of its own and gives the size. */
export function packMessage<T extends object>(output: ByteWriter, codec: OrcCodec, message: T, fields: Fields<T>): number {
	const bytes = new ByteWriter(1024);
	writeMessage(bytes, message, fields);
	const stream = new OutStream(codec);
	stream.write(bytes.view());
	return stream.flush(output);
}
