import { cityHash64Into } from "./city.ts";

const SLASH = 0x2f;

/** `/`, `?` or `#`. */
function endsPart(byte: number): boolean {
	return byte === SLASH || byte === 0x3f || byte === 0x23;
}

/** A hash of a URL without the `/`, `?` or `#` at its end. */
export function urlHashInto(bytes: Uint8Array, start: number, end: number, out: Int32Array, at: number): void {
	cityHash64Into(bytes, start, end > start && endsPart(bytes[end - 1]!) ? end - 1 : end, out, at);
}

/** The end of the URL cut down to a level: the domain is level 0. Gives `start` if there is no such level. */
export function urlLevelEnd(level: number, bytes: Uint8Array, start: number, end: number): number {
	let p = start;
	// The bounds themselves (a, z, 0 and 9) are left out, as in the original.
	while (p < end && ((bytes[p]! > 0x61 && bytes[p]! < 0x7a) || (bytes[p]! > 0x30 && bytes[p]! < 0x39))) p++;
	const hasProtocol = p > start && p + 3 < end && bytes[p] === 0x3a && bytes[p + 1] === SLASH && bytes[p + 2] === SLASH;
	if (!hasProtocol) return level === 0 ? end : start;
	p += 3;
	while (p < end && !endsPart(bytes[p]!)) p++;
	if (p < end) p++;
	let found = 0;
	while (found < level && p < end) {
		while (p < end && endsPart(bytes[p]!)) p++;
		if (p === end) break;
		while (p < end && !endsPart(bytes[p]!)) p++;
		if (p < end) p++;
		found++;
	}
	return found === level ? p : start;
}
