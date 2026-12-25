import { exp } from "./exp.ts";
import { powTable } from "./log-tables.ts";

const number = new Float64Array(1);
const words = new Int32Array(number.buffer);

/** Upper word of the number where the table starts. */
const START = 0x3fe69555;

const LN2_HIGH = 0.6931471805598903;
const LN2_LOW = 5.497923018708371e-14;

/** x ** y for a positive x, and a y that is neither too small nor too large. */
function positive(x: number, y: number): number {
	const isTiny = x < 2 ** -1022;
	number[0] = isTiny ? x * 2 ** 52 : x;
	const distance = words[1]! - START;
	const place = 3 * ((distance >> 13) & 127);
	const power = (distance >> 20) - (isTiny ? 52 : 0);
	words[1]! -= distance & 0xfff00000;
	// log(x) in two parts, first of the number without its power of 2
	const z = number[0]!;
	words[1]! += words[0]! < 0 ? 1 : 0;
	words[0] = 0;
	const upper = number[0]!;
	const inverse = powTable[place]!;
	const high = upper * inverse - 1;
	const low = (z - upper) * inverse;
	const r = high + low;
	const whole = power * LN2_HIGH + powTable[place + 1]!;
	const sum = whole + r;
	const half = -0.5 * r;
	const half2 = r * half;
	const upperHalf = -0.5 * high;
	const upperHalf2 = high * upperHalf;
	const first = sum + upperHalf2;
	const last =
		0.1999999998830994 * 4 + r * (-0.16666666658719348 * 4) + half2 * (0.14286370355743763 * -8 + r * (-0.12500519079594427 * -8));
	const series = r * half2 * (0.3333333333333339 * -2 + r * (-0.25000000000000033 * -2) + half2 * last);
	const rest = power * LN2_LOW + powTable[place + 2]! + (whole - sum + r) + low * (half + upperHalf) + (sum - first + upperHalf2) + series;
	const log = first + rest;
	const logTail = first - log + rest;
	// the product with y, also in two parts
	const yHigh = cut(y);
	const logHigh = cut(log);
	return exp(yHigh * logHigh, (y - yHigh) * logHigh + y * (log - logHigh + logTail));
}

/** A number without its lowest 27 bits. */
function cut(x: number): number {
	number[0] = x;
	words[0]! &= -134217728;
	return number[0]!;
}

/** x ** y with the very same bits as in Proton (the pow of musl). `Math.pow` can differ in the last one. */
export function pow(x: number, y: number): number {
	const size = Math.abs(y);
	// not the usual numbers: what they give is exact
	if (y === 0 || x === 1) return 1;
	if (x === 0 || !(size < 2 ** 63) || !(Math.abs(x) < Number.POSITIVE_INFINITY))
		return x === -1 && size === Number.POSITIVE_INFINITY ? 1 : x ** y;
	if (x < 0) {
		if (!Number.isInteger(y)) return Number.NaN;
		return y % 2 === 0 ? pow(-x, y) : -pow(-x, y);
	}
	if (size < 2 ** -65) return x > 1 ? 1 + y : 1 - y;
	return positive(x, y);
}
