/** Logarithms with the very same bits as in Proton, which has those of musl. The ones of `Math` can differ in the last one. */
import { log2Centers, log2Table, logCenters, logTable } from "./log-tables.ts";

const number = new Float64Array(1);
const words = new Int32Array(number.buffer);

/** Upper word of the number where the tables start. */
const START = 0x3fe60000;

const LN2_HIGH = 0.6931471805598903;
const LN2_LOW = 5.497923018708371e-14;

/** log(1 + r) for a small r. */
function nearOne(r: number): number {
	const r2 = r * r;
	const r3 = r * r2;
	const last = 0.11110712032936046 + r * -0.10000486757818193 + r2 * 0.09181994006195467 + r3 * -0.08328363062289341;
	const middle = -0.16666666669929706 + r * 0.14285715076560868 + r2 * -0.12499997863982555 + r3 * last;
	const first = r3 * (0.3333333333333352 + r * -0.24999999999998432 + r2 * 0.19999999999320328 + r3 * middle);
	const shifted = r * 134217728;
	const high = r + shifted - shifted;
	const low = r - high;
	const square = high * high * -0.5;
	const sum = r + square;
	return first + (r - sum + square + -0.5 * low * (high + r)) + sum;
}

/** The logarithm of 0, of infinity and of what is no positive number. */
function atTheEnds(x: number): number {
	return x === 0 ? Number.NEGATIVE_INFINITY : x === Number.POSITIVE_INFINITY ? x : Number.NaN;
}

/** The natural logarithm. */
export function log(x: number): number {
	if (x >= 0.9375 && x < 1.064697265625) return x === 1 ? 0 : nearOne(x - 1);
	if (!(x > 0 && x < Number.POSITIVE_INFINITY)) return atTheEnds(x);
	const isTiny = x < 2 ** -1022;
	number[0] = isTiny ? x * 2 ** 52 : x;
	const distance = words[1]! - START;
	const place = 2 * ((distance >> 13) & 127);
	const power = (distance >> 20) - (isTiny ? 52 : 0);
	words[1]! -= distance & 0xfff00000;
	const r = (number[0]! - logCenters[place]! - logCenters[place + 1]!) * logTable[place]!;
	const whole = power * LN2_HIGH + logTable[place + 1]!;
	const high = whole + r;
	const low = whole - high + r + power * LN2_LOW;
	const r2 = r * r;
	const rest = 0.33333333331825593 + r * -0.2499999999622955 + r2 * (0.20000304511814496 + r * -0.16667054827627667);
	return low + r2 * -0.5000000000000001 + r * r2 * rest + high;
}

const PER_LN2_HIGH = 1.4426950407214463;
const PER_LN2_LOW = 1.6751713164886512e-10;

/** A number without the lower half of its bits. */
function upperHalf(x: number): number {
	number[0] = x;
	words[0] = 0;
	return number[0]!;
}

function log2NearOne(r: number): number {
	const upper = upperHalf(r);
	const high = upper * PER_LN2_HIGH;
	const low = (r - upper) * PER_LN2_HIGH + r * PER_LN2_LOW;
	const r2 = r * r;
	const r4 = r2 * r2;
	const first = r2 * (-0.7213475204444817 + r * 0.48089834696298744);
	const sum = high + first;
	const last = -0.18033596705327856 + r * 0.1603032746063156 + r2 * (-0.14483316576701266 + r * 0.13046826811283835);
	const middle = -0.360673760222145 + r * 0.2885390081805197 + r2 * (-0.24044917405728863 + r * 0.2060992861022954);
	return sum + (low + (high - sum + first) + r4 * (middle + r4 * last));
}

/** The logarithm with base 2. */
export function log2(x: number): number {
	if (x >= 0.9576029777526855 && x < 1.0442743301391602) return x === 1 ? 0 : log2NearOne(x - 1);
	if (!(x > 0 && x < Number.POSITIVE_INFINITY)) return atTheEnds(x);
	const isTiny = x < 2 ** -1022;
	number[0] = isTiny ? x * 2 ** 52 : x;
	const distance = words[1]! - START;
	const place = 2 * ((distance >> 14) & 63);
	const power = (distance >> 20) - (isTiny ? 52 : 0);
	words[1]! -= distance & 0xfff00000;
	const r = (number[0]! - log2Centers[place]! - log2Centers[place + 1]!) * log2Table[place]!;
	const upper = upperHalf(r);
	const first = upper * PER_LN2_HIGH;
	const second = (r - upper) * PER_LN2_HIGH + r * PER_LN2_LOW;
	const whole = power + log2Table[place + 1]!;
	const high = whole + first;
	const low = whole - high + first + second;
	const r2 = r * r;
	const last = -0.2404693555628422 + r * 0.2061202382173603;
	const rest = -0.7213475204444882 + r * 0.4808983469629985 + r2 * (-0.36067375954075914 + r * 0.2885390073180969) + r2 * r2 * last;
	return low + r2 * rest + high;
}
