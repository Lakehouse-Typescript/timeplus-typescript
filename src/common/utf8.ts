import { nodeModule } from "./node.ts";

/** Node.js is faster at looking through so many bytes. */
const WORTH_A_CALL = 512;

/** The number of bytes of the character at `position`, or 0 if there is no valid one. */
export function utf8Length(bytes: Uint8Array, position: number, end: number): number {
	const first = bytes[position]!;
	if (first < 0x80) return 1;
	const length = first < 0xc2 ? 0 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : first < 0xf5 ? 4 : 0;
	if (length === 0 || position + length > end) return 0;
	for (let i = 1; i < length; i++) if ((bytes[position + i]! & 0xc0) !== 0x80) return 0;
	const second = bytes[position + 1]!;
	if (first === 0xe0 && second < 0xa0) return 0;
	if (first === 0xed && second > 0x9f) return 0;
	if (first === 0xf0 && second < 0x90) return 0;
	if (first === 0xf4 && second > 0x8f) return 0;
	return length;
}

/** The place of the first byte that is not valid UTF-8, or -1. */
export function findInvalidUtf8(bytes: Uint8Array, start: number, end: number): number {
	if (end - start >= WORTH_A_CALL && nodeModule("node:buffer")?.isUtf8(bytes.subarray(start, end))) return -1;
	for (let i = start; i < end; ) {
		if (bytes[i]! < 0x80) i++;
		else {
			const length = utf8Length(bytes, i, end);
			if (length === 0) return i;
			i += length;
		}
	}
	return -1;
}

/** The number of the character at `position`, or -1 if there is no valid one. */
export function readUtf8(bytes: Uint8Array, position: number, end: number): number {
	const first = bytes[position]!;
	switch (utf8Length(bytes, position, end)) {
		case 1:
			return first;
		case 2:
			return ((first & 0x1f) << 6) | (bytes[position + 1]! & 0x3f);
		case 3:
			return ((first & 0x0f) << 12) | ((bytes[position + 1]! & 0x3f) << 6) | (bytes[position + 2]! & 0x3f);
		case 4:
			return (
				((first & 0x07) << 18) |
				((bytes[position + 1]! & 0x3f) << 12) |
				((bytes[position + 2]! & 0x3f) << 6) |
				(bytes[position + 3]! & 0x3f)
			);
		default:
			return -1;
	}
}

/** Writes a character at `position` and gives the place behind it. */
export function writeUtf8(bytes: Uint8Array, position: number, code: number): number {
	let at = position;
	if (code < 0x80) {
		bytes[at++] = code;
		return at;
	}
	if (code < 0x800) bytes[at++] = 0xc0 | (code >> 6);
	else {
		if (code < 0x10000) bytes[at++] = 0xe0 | (code >> 12);
		else {
			bytes[at++] = 0xf0 | (code >> 18);
			bytes[at++] = 0x80 | ((code >> 12) & 0x3f);
		}
		bytes[at++] = 0x80 | ((code >> 6) & 0x3f);
	}
	bytes[at++] = 0x80 | (code & 0x3f);
	return at;
}

/** The number of bytes that the first byte of a character promises. */
export function promisedLength(first: number): number {
	return first < 0xc0 || first >= 0xf8 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
}

/** The number of characters, counted by their first bytes. */
export function countCharacters(bytes: Uint8Array, start: number, end: number): number {
	let count = 0;
	for (let i = start; i < end; i++) if ((bytes[i]! & 0xc0) !== 0x80) count++;
	return count;
}
