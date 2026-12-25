/**
 * Conversions between floats and integers of 128 and 256 bits. Proton computes them with 80-bit floats, which have 64 significant bits,
 * and the results show it. Here such a float is a pair of a bigint and an exponent.
 */

function bitLength(value: bigint): number {
	return value === 0n ? 0 : value.toString(2).length;
}

/** The nearest number with so many significant bits; halves go to the even one. */
export function roundToBits(value: bigint, bits: number): bigint {
	if (value < 0n) return -roundToBits(-value, bits);
	const drop = bitLength(value) - bits;
	if (drop <= 0) return value;
	const unit = 1n << BigInt(drop);
	const rest = value & (unit - 1n);
	const half = unit >> 1n;
	const low = value - rest;
	const up = rest > half || (rest === half && (low & unit) !== 0n);
	return up ? low + unit : low;
}

const word = (1n << 64n) - 1n;

function toExtended(value: bigint): bigint {
	const size = value < 0n ? -value : value;
	const words: bigint[] = [];
	for (let rest = size; rest > 0n; rest >>= 64n) words.unshift(rest & word);
	let result = 0n;
	for (const part of words) result = roundToBits(roundToBits(roundToBits(result * word, 64) + result, 64) + part, 64);
	return value < 0n ? -result : result;
}

/** An integer of 128 or 256 bits as a double, rounded the way Proton does it. */
export function wideToDouble(value: bigint): number {
	// One word fits into the 80-bit float as it is.
	return value <= word && value >= -word ? Number(value) : Number(toExtended(value));
}

export function wideToSingle(value: bigint): number {
	if (value <= Number.MAX_SAFE_INTEGER && value >= Number.MIN_SAFE_INTEGER) return Math.fround(Number(value));
	return Number(roundToBits(toExtended(value), 24));
}

const least64 = -(1n << 63n);

/** A float as a wide integer. The caller cuts the result to the size it needs. */
export function floatToWide(value: number, single: boolean): bigint {
	const fits = value > -(2 ** 63) && value < 2 ** 63;
	if (single) {
		// Proton takes the low 64 bits and fills the rest with the sign, whatever the value.
		const low = BigInt.asUintN(64, fits ? BigInt(Math.trunc(value)) : least64);
		return value < 0 ? low - (1n << 64n) : low;
	}
	if (fits) return BigInt(Math.trunc(value));
	if (!Number.isFinite(value)) return 0n;
	const size = BigInt(Math.abs(value));
	// size / (2^64 - 1) with 64 significant bits; the numerator is made long enough to have them all.
	const shift = 200n;
	const quotient = roundToBits(((size << shift) / word) | ((size << shift) % word === 0n ? 0n : 1n), 64);
	const whole = quotient >> shift;
	const result = whole <= word ? whole : multiplyDouble(Number(whole));
	const rest = roundToBits(size - roundToBits(whole * word, 64), 64);
	const sum = result * word + BigInt.asUintN(64, rest);
	return value < 0 ? -sum : sum;
}

/** The step for numbers that are too large for the first one; it works with doubles. */
function multiplyDouble(value: number): bigint {
	const alpha = value / 2 ** 64;
	const whole = Math.floor(alpha);
	const result = alpha <= 2 ** 64 ? BigInt(whole) : multiplyDouble(alpha);
	return result * word + BigInt.asUintN(64, BigInt(Math.trunc(value - whole * 2 ** 64)));
}
