// biome-ignore-all lint/complexity/useMathMinMax: Math.min treats nan in another way and takes no bigint
/** The loops of arithmetic. Each operation has its own ones, so that the engine can compile them for one kind of array. */

export function plusDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! + b[i]!;
}

export function minusDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! - b[i]!;
}

export function multiplyDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! * b[i]!;
}

export function plusInts(a: Int32Array, b: Int32Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, BigInt(a[i]!) + BigInt(b[i]!));
}

export function minusInts(a: Int32Array, b: Int32Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, BigInt(a[i]!) - BigInt(b[i]!));
}

export function multiplyInts(a: Int32Array, b: Int32Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, BigInt(a[i]!) * BigInt(b[i]!));
}

export function divideDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! / b[i]!;
}

/** Division without a fraction. Exact for integers of up to 53 bits. */
export function quotientDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = Math.trunc(a[i]! / b[i]!);
}

export function quotientSingles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = Math.fround(Math.fround(a[i]!) / Math.fround(b[i]!));
}

/** Exact for integers of up to 32 bits; for floats this is what Proton computes too. */
export function remainderDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) {
		const x = a[i]!;
		const y = b[i]!;
		out[i] = x - Math.trunc(x / y) * y;
	}
}

export function positiveRemainderDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) {
		const x = a[i]!;
		const y = b[i]!;
		const rest = x - Math.trunc(x / y) * y;
		out[i] = rest < 0 ? rest + Math.abs(y) : rest;
	}
}

export function leastDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! < b[i]! ? a[i]! : b[i]!;
}

export function greatestDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! > b[i]! ? a[i]! : b[i]!;
}

// V8 turns bigints that are read from and stored to 64-bit arrays into plain machine arithmetic, faster than two words of 32 bits.

export function plusBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! + b[i]!);
}

export function minusBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! - b[i]!);
}

export function multiplyBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! * b[i]!);
}

export function quotientBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! / b[i]!);
}

export function remainderBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! % b[i]!);
}

/** Bits of numbers that are too large for {@link unsignedDivision}. */
const TOO_LARGE = 0xc0000000 | 0;

/**
 * Division of unsigned numbers of 64 bits by means of the one for signed numbers, as there is no quick way for the others: half of the number is
 * divided, and twice the result is right or too small by one.
 */
function unsignedDivision(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number, wantsRest: boolean): void {
	for (let i = 0; i < count; i++) {
		const divisor = b[i]!;
		const half = BigInt.asIntN(64, BigInt.asUintN(64, a[i]!) >> 1n);
		const quotient = BigInt.asIntN(64, BigInt.asIntN(64, half / divisor) << 1n);
		const rest = BigInt.asIntN(64, a[i]! - BigInt.asIntN(64, quotient * divisor));
		if (wantsRest) out[i] = rest >= divisor ? BigInt.asIntN(64, rest - divisor) : rest;
		else out[i] = rest >= divisor ? BigInt.asIntN(64, quotient + 1n) : quotient;
	}
}

/** Up to this divisor a rest and 32 more bits are exact as a double. */
const SMALL_DIVISOR = 1 << 21;

function areSmall(divisors: BigInt64Array, count: number): boolean {
	const words = new Int32Array(divisors.buffer, divisors.byteOffset, count * 2);
	for (let i = 0; i < words.length; i += 2) if (words[i + 1] !== 0 || words[i]! >>> 0 > SMALL_DIVISOR) return false;
	return true;
}

/** A quotient without its fraction, by means of `inverse`, which is 1 / divisor: that gives it or a number next to it. */
function quotientOf(value: number, divisor: number, inverse: number): number {
	const quotient = Math.floor(value * inverse);
	const rest = value - quotient * divisor;
	return rest < 0 ? quotient - 1 : rest >= divisor ? quotient + 1 : quotient;
}

/** Division of unsigned numbers of 64 bits by small ones: 32 bits after the other, as on paper. */
function smallDivision(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number, wantsRest: boolean): void {
	const [numbers, divisors, results] = [a, b, out].map((all) => new Int32Array(all.buffer, all.byteOffset, count * 2)) as Int32Array[];
	let divisor = 0;
	let inverse = 0;
	for (let i = 0; i < 2 * count; i += 2) {
		if (divisors![i] !== divisor) {
			divisor = divisors![i]!;
			inverse = 1 / divisor;
		}
		const high = numbers![i + 1]! >>> 0;
		const above = quotientOf(high, divisor, inverse);
		const value = (high - above * divisor) * 4294967296 + (numbers![i]! >>> 0);
		const below = quotientOf(value, divisor, inverse);
		results![i] = wantsRest ? value - below * divisor : below;
		results![i + 1] = wantsRest ? 0 : above;
	}
}

export function quotientUnsigned(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	if ((topBits(a, count) | topBits(b, count)) >= 0) quotientBigs(a, b, out, count);
	else if (areSmall(b, count)) smallDivision(a, b, out, count, false);
	else if ((topBits(b, count) & TOO_LARGE) === 0) unsignedDivision(a, b, out, count, false);
	else for (let i = 0; i < count; i++) out[i] = BigInt.asUintN(64, a[i]!) / BigInt.asUintN(64, b[i]!);
}

export function remainderUnsigned(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	if ((topBits(a, count) | topBits(b, count)) >= 0) remainderBigs(a, b, out, count);
	else if (areSmall(b, count)) smallDivision(a, b, out, count, true);
	else if ((topBits(b, count) & TOO_LARGE) === 0) unsignedDivision(a, b, out, count, true);
	else for (let i = 0; i < count; i++) out[i] = BigInt.asUintN(64, a[i]!) % BigInt.asUintN(64, b[i]!);
}

/** The upper halves of all numbers, joined by "or". */
function topBits(values: BigInt64Array, count: number): number {
	const words = new Int32Array(values.buffer, values.byteOffset, count * 2);
	let bits = 0;
	for (let i = 1; i < words.length; i += 2) bits |= words[i]!;
	return bits;
}

export function leastBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! < b[i]! ? a[i]! : b[i]!;
}

export function greatestBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! > b[i]! ? a[i]! : b[i]!;
}

export function andBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! & b[i]!);
}

export function orBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! | b[i]!);
}

export function xorBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! ^ b[i]!);
}

export function andDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! & b[i]!;
}

export function orDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! | b[i]!;
}

export function xorDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! ^ b[i]!;
}
