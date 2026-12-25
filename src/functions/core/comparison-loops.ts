/** The loops of comparisons. `greater` is `less` with its sides swapped, so there are four per kind of array. */

export function equalDoubles(a: Float64Array, b: Float64Array, out: Uint8Array, start: number, count: number): void {
	for (let i = 0; i < count; i++) out[start + i] = a[i]! === b[i]! ? 1 : 0;
}

export function unequalDoubles(a: Float64Array, b: Float64Array, out: Uint8Array, start: number, count: number): void {
	for (let i = 0; i < count; i++) out[start + i] = a[i]! === b[i]! ? 0 : 1;
}

export function lessDoubles(a: Float64Array, b: Float64Array, out: Uint8Array, start: number, count: number): void {
	for (let i = 0; i < count; i++) out[start + i] = a[i]! < b[i]! ? 1 : 0;
}

export function lessOrEqualDoubles(a: Float64Array, b: Float64Array, out: Uint8Array, start: number, count: number): void {
	for (let i = 0; i < count; i++) out[start + i] = a[i]! <= b[i]! ? 1 : 0;
}

export function equalBigs(a: BigInt64Array, b: BigInt64Array, out: Uint8Array, start: number, count: number): void {
	for (let i = 0; i < count; i++) out[start + i] = a[i]! === b[i]! ? 1 : 0;
}

export function unequalBigs(a: BigInt64Array, b: BigInt64Array, out: Uint8Array, start: number, count: number): void {
	for (let i = 0; i < count; i++) out[start + i] = a[i]! === b[i]! ? 0 : 1;
}

export function lessBigs(a: BigInt64Array, b: BigInt64Array, out: Uint8Array, start: number, count: number): void {
	for (let i = 0; i < count; i++) out[start + i] = a[i]! < b[i]! ? 1 : 0;
}

export function lessOrEqualBigs(a: BigInt64Array, b: BigInt64Array, out: Uint8Array, start: number, count: number): void {
	for (let i = 0; i < count; i++) out[start + i] = a[i]! <= b[i]! ? 1 : 0;
}

/** Changes the order of unsigned numbers into that of signed ones. */
export function flipSigns(values: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, values[i]! ^ -0x8000000000000000n);
}

/** True if the highest bit of some number is set. */
export function hasHighBit(values: BigInt64Array, count: number): boolean {
	const words = new Int32Array(values.buffer, values.byteOffset, count * 2);
	let bits = 0;
	for (let i = 1; i < words.length; i += 2) bits |= words[i]!;
	return bits < 0;
}

/** True if a double has all of its value, because all were made from integers of at most 53 bits. */
export function areExact(values: Float64Array, count: number): boolean {
	let exact = true;
	for (let i = 0; i < count; i++) exact &&= values[i]! < 9007199254740992 && values[i]! > -9007199254740992;
	return exact;
}

export type Chars = Uint8Array;

/** Compares two pieces of text byte by byte. */
export function compareBytes(a: Chars, aStart: number, aEnd: number, b: Chars, bStart: number, bEnd: number): number {
	const aSize = aEnd - aStart;
	const bSize = bEnd - bStart;
	const common = aSize < bSize ? aSize : bSize;
	for (let i = 0; i < common; i++) {
		const x = a[aStart + i]!;
		const y = b[bStart + i]!;
		if (x !== y) return x < y ? -1 : 1;
	}
	return aSize === bSize ? 0 : aSize < bSize ? -1 : 1;
}

/** The same, but zero bytes at the end of the longer text do not count. */
export function comparePadded(a: Chars, aStart: number, aEnd: number, b: Chars, bStart: number, bEnd: number): number {
	const aSize = aEnd - aStart;
	const bSize = bEnd - bStart;
	const common = aSize < bSize ? aSize : bSize;
	for (let i = 0; i < common; i++) {
		const x = a[aStart + i]!;
		const y = b[bStart + i]!;
		if (x !== y) return x < y ? -1 : 1;
	}
	for (let i = aStart + common; i < aEnd; i++) if (a[i] !== 0) return 1;
	for (let i = bStart + common; i < bEnd; i++) if (b[i] !== 0) return -1;
	return 0;
}

function equalBytes(a: Chars, aStart: number, b: Chars, bStart: number, size: number): boolean {
	for (let i = 0; i < size; i++) if (a[aStart + i] !== b[bStart + i]) return false;
	return true;
}

/** Compares strings with one constant; `yes` is the answer for those that are equal. */
export function equalConstant(chars: Chars, offsets: Uint32Array, text: Chars, out: Uint8Array, yes: number): void {
	const size = text.length;
	const no = 1 - yes;
	if (size === 0) {
		for (let row = 0; row < out.length; row++) out[row] = offsets[row] === offsets[row + 1] ? yes : no;
		return;
	}
	const first = text[0]!;
	for (let row = 0; row < out.length; row++) {
		const start = offsets[row]!;
		out[row] = offsets[row + 1]! - start === size && chars[start] === first && equalBytes(chars, start, text, 0, size) ? yes : no;
	}
}

export function equalStrings(
	a: Chars,
	aOffsets: Uint32Array,
	b: Chars,
	bOffsets: Uint32Array,
	out: Uint8Array,
	yes: number,
): void {
	const no = 1 - yes;
	for (let row = 0; row < out.length; row++) {
		const aStart = aOffsets[row]!;
		const bStart = bOffsets[row]!;
		const size = aOffsets[row + 1]! - aStart;
		out[row] = size === bOffsets[row + 1]! - bStart && equalBytes(a, aStart, b, bStart, size) ? yes : no;
	}
}
