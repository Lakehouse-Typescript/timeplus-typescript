/** Base64 with the usual alphabet, and Base58 as Bitcoin has it. */

const digits64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const digits58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const PADDING = 61;

const codesOf = (digits: string): Uint8Array => Uint8Array.from(digits, (digit) => digit.charCodeAt(0));

/** The value for each code of a digit; 255 for all other bytes. */
function valuesOf(digits: string): Uint8Array {
	const values = new Uint8Array(256).fill(255);
	for (let i = 0; i < digits.length; i++) values[digits.charCodeAt(i)] = i;
	return values;
}

const codes64 = codesOf(digits64);
const values64 = valuesOf(digits64);
const codes58 = codesOf(digits58);
const values58 = valuesOf(digits58);

export const base64Length = (bytes: number): number => Math.ceil(bytes / 3) * 4;

/** Writes `source[start, end)` as Base64 with padding to `target` from `at` on, and gives the place behind it. */
export function encodeBase64(source: Uint8Array, start: number, end: number, target: Uint8Array, at: number): number {
	let i = start;
	for (; i + 2 < end; i += 3) {
		const bits = (source[i]! << 16) | (source[i + 1]! << 8) | source[i + 2]!;
		target[at++] = codes64[bits >> 18]!;
		target[at++] = codes64[(bits >> 12) & 63]!;
		target[at++] = codes64[(bits >> 6) & 63]!;
		target[at++] = codes64[bits & 63]!;
	}
	if (i === end) return at;
	const isPair = i + 1 < end;
	const bits = (source[i]! << 16) | (isPair ? source[i + 1]! << 8 : 0);
	target[at++] = codes64[bits >> 18]!;
	target[at++] = codes64[(bits >> 12) & 63]!;
	target[at++] = isPair ? codes64[(bits >> 6) & 63]! : PADDING;
	target[at++] = PADDING;
	return at;
}

/**
 * Reads Base64 in `source[start, end)` and writes the bytes to `target` from `at` on. Gives the place behind them, or -1 if the text is wrong.
 * Padding may be left out. Bits that are left over do not matter, and a single digit at the end is a byte too.
 */
export function decodeBase64(source: Uint8Array, start: number, end: number, target: Uint8Array, at: number): number {
	let stop = end;
	if ((end - start) % 4 === 0) while (stop > end - 3 && stop > start && source[stop - 1] === PADDING) stop--;
	let i = start;
	for (; i + 3 < stop; i += 4) {
		const a = values64[source[i]!]!;
		const b = values64[source[i + 1]!]!;
		const c = values64[source[i + 2]!]!;
		const d = values64[source[i + 3]!]!;
		if ((a | b | c | d) > 63) return -1;
		const bits = (a << 18) | (b << 12) | (c << 6) | d;
		target[at++] = bits >> 16;
		target[at++] = bits >> 8;
		target[at++] = bits;
	}
	if (i === stop) return at;
	const a = values64[source[i]!]!;
	const b = i + 1 < stop ? values64[source[i + 1]!]! : 0;
	const c = i + 2 < stop ? values64[source[i + 2]!]! : 0;
	if ((a | b | c) > 63) return -1;
	target[at++] = (a << 2) | (b >> 4);
	if (i + 2 < stop) target[at++] = (b << 4) | (c >> 2);
	return at;
}

/** Writes a number in another base: `source[start, end)` has digits of one base, the result has those of the other, the highest first. */
function changeBase(
	source: Uint8Array,
	start: number,
	end: number,
	target: Uint8Array,
	at: number,
	[from, to]: readonly [from: number, to: number],
	valueOf?: Uint8Array,
): number {
	let length = 0;
	for (let i = start; i < end; i++) {
		let carry = valueOf ? valueOf[source[i]!]! : source[i]!;
		if (carry >= from) return -1;
		for (let j = at; j < at + length; j++) {
			carry += target[j]! * from;
			target[j] = carry % to;
			carry = (carry / to) | 0;
		}
		for (; carry > 0; carry = (carry / to) | 0) target[at + length++] = carry % to;
	}
	target.subarray(at, at + length).reverse();
	return at + length;
}

/** Writes `source[start, end)` as Base58 to `target` from `at` on, and gives the place behind it. There are up to 1.4 digits for a byte. */
export function encodeBase58(source: Uint8Array, start: number, end: number, target: Uint8Array, at: number): number {
	let i = start;
	for (; i < end && source[i] === 0; i++) target[at++] = codes58[0]!;
	const stop = changeBase(source, i, end, target, at, [256, 58]);
	for (let j = at; j < stop; j++) target[j] = codes58[target[j]!]!;
	return stop;
}

/** Reads Base58 in `source[start, end)` and writes the bytes to `target` from `at` on. Gives the place behind them, or -1 for wrong digits. */
export function decodeBase58(source: Uint8Array, start: number, end: number, target: Uint8Array, at: number): number {
	let i = start;
	for (; i < end && source[i] === codes58[0]; i++) target[at++] = 0;
	return changeBase(source, i, end, target, at, [58, 256], values58);
}
