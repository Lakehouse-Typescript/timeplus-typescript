/** What the compressor and the decompressor of bzip2 have in common. */

/** The first bytes of a block and of the end. They are the digits of pi and of its square root. */
export const BLOCK_MAGIC = [0x31, 0x41, 0x59, 0x26, 0x53, 0x59];
export const END_MAGIC = [0x17, 0x72, 0x45, 0x38, 0x50, 0x90];
/** The size of a block for each level. */
export const BLOCK_UNIT = 100_000;
/** After this many symbols another table of codes may be used. */
export const GROUP_SIZE = 50;
export const MOST_TABLES = 6;
/** The symbols that count how often the first byte of the list comes. The other ones are places in the list. */
export const RUN_A = 0;
export const RUN_B = 1;

/** CRC-32 with the highest bit first. */
const crcTable = Int32Array.from({ length: 256 }, (_, byte) => {
	let crc = byte << 24;
	for (let i = 0; i < 8; i++) crc = crc < 0 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
	return crc;
});

/** The sum of a block starts with -1 and is inverted at the end. */
export function updateCrc(crc: number, bytes: Uint8Array, start: number, end: number): number {
	for (let i = start; i < end; i++) crc = (crc << 8) ^ crcTable[(crc >>> 24) ^ bytes[i]!]!;
	return crc;
}

/** Adds the sum of a block to the one of the stream. */
export const addToStreamCrc = (stream: number, block: number): number => ((stream << 1) | (stream >>> 31)) ^ block;
