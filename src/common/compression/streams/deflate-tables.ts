/** Numbers that the format of deflate gives. */

/** Matches are 3 to 258 bytes long. A symbol from 257 on stands for a length, with some more bits that are added to the base. */
export const lengthBits = Uint8Array.from("00000000111122223333444455550", Number);
export const lengthBases = Uint16Array.from([
	...[3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258],
]);
export const distanceBits = Uint8Array.from({ length: 30 }, (_, i) => Math.max((i >> 1) - 1, 0));
export const distanceBases = Uint16Array.from({ length: 30 }, (_, i) => (i < 2 ? i + 1 : ((2 + (i & 1)) << ((i >> 1) - 1)) + 1));

/** The order in which the lengths of the codes for code lengths are written. */
export const codeLengthOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Lengths of the codes that need not be written. */
export const fixedLiteralLengths = Uint8Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8));
export const fixedDistanceLengths = new Uint8Array(32).fill(5);

export const END_OF_BLOCK = 256;
export const MAX_MATCH = 258;
export const WINDOW_SIZE = 32768;
