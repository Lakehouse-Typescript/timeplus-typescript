/**
 * Trigonometric functions whose results are nearly always the double next to the true value.
 *
 * Sine and cosine are computed as sums of two doubles, from a table and short series. The inverse functions start with what `Math` gives, which
 * is wrong in the last bit at most, and take one step of Newton's method with those sums.
 */
import { cosineOf, halfPi, highAndLow, remainderOfHalfPi, sineOf } from "./fixed-point.ts";

/** The table has the angles k / 64 up to pi / 4. */
const STEPS = 64;
const angleCount = 52;

/** For each angle its sine and its cosine, each as a number of 24 bits and the rest. */
const table = new Float64Array(4 * angleCount);
for (let k = 0; k < angleCount; k++) {
	table.set(highAndLow(sineOf(k, STEPS), true), 4 * k);
	table.set(highAndLow(cosineOf(k, STEPS), true), 4 * k + 2);
}

const [HALF_PI, HALF_PI_LOW] = highAndLow(halfPi(200)) as [number, number];

/** Pi / 2 in parts of 33 bits, so that their products with numbers up to 2 ** 20 are exact, and what is left. */
const PART1 = Math.round(HALF_PI * 2 ** 32) / 2 ** 32;
const PART2 = Math.round((HALF_PI - PART1 + HALF_PI_LOW) * 2 ** 65) / 2 ** 65;
const [PART3, PART4] = highAndLow(halfPi(200) - BigInt(PART1 * 2 ** 32) * 2n ** 168n - BigInt(PART2 * 2 ** 65) * 2n ** 135n, true) as [
	number,
	number,
];

/** The sine (0 and 1) and the cosine (2 and 3) of the last angle, each as a sum of two numbers. */
const parts = new Float64Array(4);
/** The last angle without its multiples of pi / 2, as a sum of two numbers. */
const angle = new Float64Array(2);

const splitter = 134217729;

/** What a * b lost when it was rounded to `product`. */
export function lostOf(a: number, b: number, product: number): number {
	const a1 = a * splitter;
	const b1 = b * splitter;
	const aHigh = a1 - (a1 - a);
	const bHigh = b1 - (b1 - b);
	const aLow = a - aHigh;
	const bLow = b - bHigh;
	return aLow * bLow - (product - aHigh * bHigh - aLow * bHigh - aHigh * bLow);
}

/** Computes `parts` for an angle in two parts between -pi / 4 and pi / 4. */
function computeParts(high: number, low: number): void {
	const isNegative = high < 0;
	const size = isNegative ? -high : high;
	const step = Math.round(size * STEPS);
	const sine = table[4 * step]!;
	const sineRest = table[4 * step + 1]!;
	const cosine = table[4 * step + 2]!;
	const cosineRest = table[4 * step + 3]!;
	const distance = size - step / STEPS;
	const distanceLow = isNegative ? -low : low;
	// 24 bits of the distance give exact products with the 24 bits from the table
	const d = Math.fround(distance);
	const rest = distance - d + distanceLow;
	const square = distance * distance;
	const sineLess =
		distance * square * (-1 / 6 + square * (1 / 120 + square * (-1 / 5040 + square * (1 / 362880)))) - (square * distanceLow) / 2;
	const cosineLess = square * (-1 / 2 + square * (1 / 24 + square * (-1 / 720 + square * (1 / 40320)))) - distance * distanceLow;

	const wholeSine = sine + sineRest;
	const wholeCosine = cosine + cosineRest;
	const first = cosine * d;
	const sineSum = sine + first;
	const sineSmall =
		sine - sineSum + first + (cosineRest * d + sineRest + (wholeCosine * rest + (wholeSine * cosineLess + wholeCosine * sineLess)));
	parts[0] = isNegative ? -sineSum : sineSum;
	parts[1] = isNegative ? -sineSmall : sineSmall;
	const second = sine * d;
	const cosineSum = cosine - second;
	parts[2] = cosineSum;
	parts[3] =
		cosine - cosineSum - second + (cosineRest - sineRest * d + (wholeCosine * cosineLess - (wholeSine * rest + wholeSine * sineLess)));
}

/** Takes the multiples of pi / 2 from x, puts what is left into `angle` and gives the number of the quarter. */
function reduce(x: number): number {
	const size = Math.abs(x);
	if (size <= Math.PI / 4) {
		angle[0] = x;
		angle[1] = 0;
		return 0;
	}
	if (size > 1e6) return remainderOfHalfPi(x, angle);
	const count = Math.round(x * (2 / Math.PI));
	const first = x - count * PART1;
	const step2 = count * PART2;
	const second = first - step2;
	const lost2 = first - second - step2;
	const step3 = count * PART3;
	const third = second - step3;
	const lost3 = Math.abs(second) >= Math.abs(step3) ? second - third - step3 : second - (third + step3);
	const small = lost2 + lost3 - count * PART4;
	const high = third + small;
	angle[0] = high;
	angle[1] = third - high + small;
	return count & 3;
}

export function sin(x: number): number {
	if (!(Math.abs(x) < Number.POSITIVE_INFINITY)) return Number.NaN;
	if (Math.abs(x) < 2 ** -27) return x;
	const quarter = reduce(x);
	computeParts(angle[0]!, angle[1]!);
	const result = quarter & 1 ? parts[2]! + parts[3]! : parts[0]! + parts[1]!;
	return quarter & 2 ? -result : result;
}

export function cos(x: number): number {
	if (!(Math.abs(x) < Number.POSITIVE_INFINITY)) return Number.NaN;
	const quarter = reduce(x);
	computeParts(angle[0]!, angle[1]!);
	const result = quarter & 1 ? parts[0]! + parts[1]! : parts[2]! + parts[3]!;
	return quarter === 1 || quarter === 2 ? -result : result;
}

export function tan(x: number): number {
	if (!(Math.abs(x) < Number.POSITIVE_INFINITY)) return Number.NaN;
	if (Math.abs(x) < 2 ** -27) return x;
	const isOdd = reduce(x) & 1;
	computeParts(angle[0]!, angle[1]!);
	const over = isOdd ? 2 : 0;
	const under = 2 - over;
	const divisor = parts[under]!;
	const result = parts[over]! / divisor;
	const product = result * divisor;
	const rest = parts[over]! - product - lostOf(result, divisor, product) + (parts[over + 1]! - result * parts[under + 1]!);
	const exact = result + rest / (divisor + parts[under + 1]!);
	return isOdd ? -exact : exact;
}

/** What is to be added to `near` for the angle, up to pi / 4, whose sine is high + low. */
function arcSineStep(near: number, high: number, low: number): number {
	computeParts(near, 0);
	return (high - parts[0]! - parts[1]! + low) / parts[2]!;
}

/** The same for the angle whose tangent is high + low. */
function arcTangentStep(near: number, high: number, low: number): number {
	computeParts(near, 0);
	const [sine, sineLow, cosine, cosineLow] = parts as unknown as [number, number, number, number];
	const product = high * cosine;
	return (product - sine + lostOf(high, cosine, product) + (high * cosineLow + low * cosine - sineLow)) / (cosine + high * sine);
}

/** a + b + c, where a is the largest and c tiny. */
function sum(a: number, b: number, c: number): number {
	const first = a + b;
	return first + (a - first + b + c);
}

/** The angle whose sine is the root of (1 - size) / 2, twice; `near` and the step to add. */
function halfAngle(size: number): [near: number, step: number] {
	const square = (1 - size) / 2;
	if (square === 0) return [0, 0];
	const root = Math.sqrt(square);
	const product = root * root;
	const rootLow = (square - product - lostOf(root, root, product)) / (2 * root);
	const near = Math.asin(root);
	return [2 * near, 2 * arcSineStep(near, root, rootLow)];
}

export function asin(x: number): number {
	const size = Math.abs(x);
	if (!(size <= 1)) return Number.NaN;
	if (size < 2 ** -27) return x;
	if (size <= 0.5) {
		const near = Math.asin(x);
		return near + arcSineStep(near, x, 0);
	}
	const [near, step] = halfAngle(size);
	const result = sum(HALF_PI, -near, HALF_PI_LOW - step);
	return x < 0 ? -result : result;
}

export function acos(x: number): number {
	const size = Math.abs(x);
	if (!(size <= 1)) return Number.NaN;
	if (size < 2 ** -60) return HALF_PI;
	if (size <= 0.5) {
		const near = Math.asin(x);
		return sum(HALF_PI, -near, HALF_PI_LOW - arcSineStep(near, x, 0));
	}
	const [near, step] = halfAngle(size);
	return x > 0 ? near + step : sum(2 * HALF_PI, -near, 2 * HALF_PI_LOW - step);
}

export function atan(x: number): number {
	const size = Math.abs(x);
	if (!(size >= 2 ** -27)) return x;
	if (size <= 1) {
		const near = Math.atan(x);
		return near + arcTangentStep(near, x, 0);
	}
	let result = HALF_PI;
	if (size < 2 ** 60) {
		const inverse = 1 / size;
		const product = inverse * size;
		const low = (1 - product - lostOf(inverse, size, product)) * inverse;
		const near = Math.atan(inverse);
		result = sum(HALF_PI, -near, HALF_PI_LOW - arcTangentStep(near, inverse, low));
	}
	return x < 0 ? -result : result;
}

export function atan2(y: number, x: number): number {
	let height = Math.abs(y);
	let width = Math.abs(x);
	// zeros, infinities and what is no number
	if (!(height > 0 && width > 0 && height < Number.POSITIVE_INFINITY && width < Number.POSITIVE_INFINITY)) return Math.atan2(y, x);
	const isSteep = height > width;
	const large = Math.max(height, width);
	if (large > 2 ** 900 || large < 2 ** -900) {
		const scale = large > 1 ? 2 ** -200 : 2 ** 200;
		height *= scale;
		width *= scale;
	}
	const over = isSteep ? width : height;
	const under = isSteep ? height : width;
	const ratio = over / under;
	if (ratio < 2 ** -60) {
		if (isSteep || x < 0) return Math.atan2(y, x);
		return y / x;
	}
	const product = ratio * under;
	const low = (over - product - lostOf(ratio, under, product)) / under;
	const near = Math.atan(ratio);
	const step = arcTangentStep(near, ratio, low);
	let result: number;
	if (!isSteep) result = x > 0 ? near + step : sum(2 * HALF_PI, -near, 2 * HALF_PI_LOW - step);
	else result = x > 0 ? sum(HALF_PI, -near, HALF_PI_LOW - step) : sum(HALF_PI, near, HALF_PI_LOW + step);
	return y < 0 ? -result : result;
}

export function hypot(x: number, y: number): number {
	let a = Math.abs(x);
	let b = Math.abs(y);
	if (a === Number.POSITIVE_INFINITY || b === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
	if (a < b) [a, b] = [b, a];
	if (!(b > a * 2 ** -54)) return a + b;
	let scale = 1;
	if (a > 2 ** 500) scale = 2 ** 600;
	else if (b < 2 ** -400) scale = 2 ** -600;
	a /= scale;
	b /= scale;
	const aSquare = a * a;
	const bSquare = b * b;
	const root = Math.sqrt(aSquare + bSquare);
	const square = root * root;
	const rest = aSquare - square + bSquare + (lostOf(a, a, aSquare) - lostOf(root, root, square) + lostOf(b, b, bSquare));
	return (root + rest / (2 * root)) * scale;
}
