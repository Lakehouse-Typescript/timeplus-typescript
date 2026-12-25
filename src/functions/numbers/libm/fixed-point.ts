/** Sine, cosine and pi with many digits, as integers that count units of 2 ** -200, or of 2 ** -digits. */

const digits = 200n;
const one = 1n << digits;

/** Sum of the series of the sine (first = 1) or the cosine (first = 0). */
function series(x: bigint, first: 0 | 1): bigint {
	const square = (x * x) >> digits;
	let term = first ? x : one;
	let sum = 0n;
	for (let n = BigInt(first); term !== 0n; n += 2n) {
		sum += term;
		term = -((term * square) >> digits) / ((n + 1n) * (n + 2n));
	}
	return sum;
}

/** sin(numerator / denominator) for small angles. */
export function sineOf(numerator: number, denominator: number): bigint {
	return series((BigInt(numerator) << digits) / BigInt(denominator), 1);
}

export function cosineOf(numerator: number, denominator: number): bigint {
	return series((BigInt(numerator) << digits) / BigInt(denominator), 0);
}

/** The angle with the tangent 1 / n, in units of 2 ** -bits. */
function arcTangentOfInverse(n: bigint, bits: bigint): bigint {
	let power = (1n << bits) / n;
	let sum = 0n;
	for (let k = 1n; power !== 0n; k += 2n) {
		sum += k % 4n === 1n ? power / k : -(power / k);
		power /= n * n;
	}
	return sum;
}

/** Pi / 2 in units of 2 ** -bits, with the formula of Machin. */
export function halfPi(bits: number): bigint {
	const more = BigInt(bits) + 32n;
	return (8n * arcTangentOfInverse(5n, more) - 2n * arcTangentOfInverse(239n, more)) >> 32n;
}

/** The number as a sum of two doubles; the first has only 24 bits if `isShort`. */
export function highAndLow(value: bigint, isShort = false): [high: number, low: number] {
	const near = Number(value) / 2 ** Number(digits);
	const high = isShort ? Math.fround(near) : near;
	return [high, Number(value - BigInt(high * 2 ** Number(digits))) / 2 ** Number(digits)];
}

let longHalfPi = 0n;
const longDigits = 1300;

/** Puts x less the nearest multiple of pi / 2 into `result`, in two parts, and gives the lowest two bits of the multiple. For |x| from 1 on. */
export function remainderOfHalfPi(x: number, result: Float64Array): number {
	longHalfPi ||= halfPi(longDigits);
	// Doubles from 1 on are whole numbers of 2 ** -52
	const scaled =
		Math.abs(x) < 2 ** 900 ? BigInt(Math.abs(x) * 2 ** 52) << BigInt(longDigits - 52) : BigInt(Math.abs(x)) << BigInt(longDigits);
	let count = scaled / longHalfPi;
	let rest = scaled - count * longHalfPi;
	if (2n * rest > longHalfPi) {
		count++;
		rest -= longHalfPi;
	}
	const [high, low] = highAndLow(rest >> (BigInt(longDigits) - digits));
	result[0] = x < 0 ? -high : high;
	result[1] = x < 0 ? -low : low;
	const quarter = Number(count & 3n);
	return x < 0 ? (4 - quarter) & 3 : quarter;
}
