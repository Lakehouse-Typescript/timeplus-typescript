/** LZO1X, in which old ORC files can be compressed. */

/**
 * Decompresses `source` to the start of `out` and gives the number of bytes, or -1 for bytes that are no valid block.
 *
 * Instructions are matches, whose last two bits say how many bytes without a match follow, or runs of such bytes. What a small instruction
 * means depends on how many bytes stood before it.
 */
export function lzoDecompress(source: Uint8Array, out: Uint8Array): number {
	const end = source.length;
	const limit = out.length;
	let p = 0;
	let o = 0;
	/** Bytes that the last instruction copied without a match; 4 stands for more than 3. */
	let copied = 0;

	/** A length that goes on in the following bytes if it is 0. */
	const lengthFrom = (start: number, most: number): number => {
		if (start !== 0) return start;
		let length = most;
		while (p < end && source[p] === 0) {
			length += 255;
			p++;
		}
		return length + (source[p++] ?? 0);
	};
	const copy = (count: number): boolean => {
		if (p + count > end || o + count > limit) return false;
		for (let i = 0; i < count; i++) out[o++] = source[p++]!;
		return true;
	};

	if (end > 0 && source[0]! > 17) {
		const count = source[p++]! - 17;
		if (!copy(count)) return -1;
		copied = Math.min(count, 4);
	}
	while (p < end) {
		const code = source[p++]!;
		if (code < 16 && copied === 0) {
			if (!copy(lengthFrom(code, 15) + 3)) return -1;
			copied = 4;
			continue;
		}
		let length: number;
		let distance: number;
		let rest = code & 3;
		if (code >= 64) {
			length = (code >> 5) + 1;
			distance = (source[p++]! << 3) + ((code >> 2) & 7) + 1;
		} else if (code >= 16) {
			const isNear = code >= 32;
			length = (isNear ? lengthFrom(code & 31, 31) : lengthFrom(code & 7, 7)) + 2;
			const word = source[p]! | (source[p + 1]! << 8);
			p += 2;
			distance = word >> 2;
			rest = word & 3;
			if (isNear) distance++;
			else {
				distance += (code & 8) << 11;
				if (distance === 0) return p <= end ? o : -1;
				distance += 16384;
			}
		} else {
			length = copied === 4 ? 3 : 2;
			distance = (source[p++]! << 2) + (code >> 2) + (copied === 4 ? 2049 : 1);
		}
		if (p > end || distance > o || o + length > limit) return -1;
		for (const stop = o + length; o < stop; o++) out[o] = out[o - distance]!;
		if (!copy(rest)) return -1;
		copied = rest;
	}
	return o;
}
