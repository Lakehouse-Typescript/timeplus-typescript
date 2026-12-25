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
