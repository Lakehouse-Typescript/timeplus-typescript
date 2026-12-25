import { compress, decompress, snappyCompress, snappyDecompress } from "../../common/compression/index.ts";

/** Numbers of the methods in batches of records. */
export const codecs = { none: 0, gzip: 1, snappy: 2, lz4: 3, zstd: 4 } as const;

const xerial = [0x82, 0x53, 0x4e, 0x41, 0x50, 0x50, 0x59, 0];

/** The clients for Java put blocks with their lengths behind a header. */
function decompressSnappy(bytes: Uint8Array): Uint8Array {
	if (!xerial.every((byte, i) => bytes[i] === byte)) return snappyDecompress(bytes);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const blocks: Uint8Array[] = [];
	let size = 0;
	for (let at = 16; at < bytes.length; ) {
		const length = view.getInt32(at);
		const block = snappyDecompress(bytes.subarray(at + 4, at + 4 + length));
		blocks.push(block);
		size += block.length;
		at += 4 + length;
	}
	const all = new Uint8Array(size);
	let at = 0;
	for (const block of blocks) {
		all.set(block, at);
		at += block.length;
	}
	return all;
}

export function decompressRecords(codec: number, bytes: Uint8Array): Uint8Array {
	switch (codec) {
		case codecs.none:
			return bytes;
		case codecs.gzip:
			return decompress("gzip", bytes);
		case codecs.snappy:
			return decompressSnappy(bytes);
		case codecs.lz4:
			return decompress("lz4", bytes);
		case codecs.zstd:
			return decompress("zstd", bytes);
		default:
			throw new Error(`Unknown compression codec ${codec}`);
	}
}

/** A level of -1 leaves it to the method. */
export function compressRecords(codec: number, level: number, bytes: Uint8Array): Uint8Array {
	switch (codec) {
		case codecs.gzip:
			return compress("gzip", bytes, { level: level < 0 ? 6 : level });
		case codecs.snappy:
			return snappyCompress(bytes);
		case codecs.lz4:
			return compress("lz4", bytes, { level: Math.max(level, 0) });
		case codecs.zstd:
			return compress("zstd", bytes, { level: level < 0 ? 3 : level });
		default:
			return bytes;
	}
}
