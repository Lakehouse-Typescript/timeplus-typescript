/** Adler-32, the checksum of zlib. */

const BASE = 65521;
/** So many bytes can be added before the sums get greater than 32 bits. */
const MANY = 5552;

/** `sum` is the result for the bytes before. */
export function adler32(bytes: Uint8Array, start = 0, end: number = bytes.length, sum = 1): number {
	let a = sum & 0xffff;
	let b = sum >>> 16;
	for (let i = start; i < end; ) {
		for (const stop = Math.min(i + MANY, end); i < stop; i++) {
			a = (a + bytes[i]!) | 0;
			b = (b + a) | 0;
		}
		a = (a >>> 0) % BASE;
		b = (b >>> 0) % BASE;
	}
	return ((b << 16) | a) >>> 0;
}
