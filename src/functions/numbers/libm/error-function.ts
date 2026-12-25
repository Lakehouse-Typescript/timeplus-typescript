/**
 * The error function, after fdlibm:
 * Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved. Developed at SunPro, a Sun Microsystems, Inc. business.
 * Permission to use, copy, modify, and distribute this software is freely granted, provided that this notice is preserved.
 */
import { exp } from "../../../common/exp.ts";

const number = new Float64Array(1);
const words = new Uint32Array(number.buffer);

const ERF_OF_1 = 0.8450629115104675;

type Coefficients = readonly number[];

/** Numerator and denominator for |x| < 0.84375 */
const smallOver: Coefficients = [
	0.12837916709551256, -0.3250421072470015, -0.02848174957559851, -0.005770270296489442, -2.3763016656650163e-5,
];
const smallUnder: Coefficients = [
	1, 0.39791722395915535, 0.0650222499887673, 0.005081306281875766, 0.00013249473800432164, -3.960228278775368e-6,
];
/** … < 1.25 */
const middleOver: Coefficients = [
	-0.0023621185607526594, 0.41485611868374833, -0.3722078760357013, 0.31834661990116175, -0.11089469428239668, 0.035478304325618236,
	-0.002166375594868791,
];
const middleUnder: Coefficients = [
	1, 0.10642088040084423, 0.540397917702171, 0.07182865441419627, 0.12617121980876164, 0.01363708391202905, 0.011984499846799107,
];
/** … < 1 / 0.35 */
const largeOver: Coefficients = [
	-0.009864944034847148, -0.6938585727071818, -10.558626225323291, -62.375332450326006, -162.39666946257347, -184.60509290671104,
	-81.2874355063066, -9.814329344169145,
];
const largeUnder: Coefficients = [
	1, 19.651271667439257, 137.65775414351904, 434.56587747522923, 645.3872717332679, 429.00814002756783, 108.63500554177944,
	6.570249770319282, -0.0604244152148581,
];
/** … < 28 */
const hugeOver: Coefficients = [
	-0.0098649429247001, -0.799283237680523, -17.757954917754752, -160.63638485582192, -637.5664433683896, -1025.0951316110772,
	-483.5191916086514,
];
const hugeUnder: Coefficients = [
	1, 30.33806074348246, 325.7925129965739, 1536.729586084437, 3199.8582195085955, 2553.0504064331644, 474.52854120695537,
	-22.44095244658582,
];

/** Value of a polynomial, added in pairs of terms. */
function polynomial(c: Coefficients, x: number): number {
	const x2 = x * x;
	const x4 = x2 * x2;
	let sum = c[0]! + x * c[1]! + x2 * (c[2]! + x * c[3]!);
	if (c.length === 5) return sum + x4 * c[4]!;
	sum += x4 * (c[4]! + x * c[5]!);
	if (c.length === 6) return sum;
	const x6 = x4 * x2;
	if (c.length === 7) return sum + x6 * c[6]!;
	sum += x6 * (c[6]! + x * c[7]!);
	return c.length === 8 ? sum : sum + x4 * x4 * c[8]!;
}

/** erf(x) / x - 1 for a small x */
function smallPart(x: number): number {
	const square = x * x;
	return polynomial(smallOver, square) / polynomial(smallUnder, square);
}

/** erf(x) - erf(1) for an x near 1 */
function middlePart(x: number): number {
	return polynomial(middleOver, x - 1) / polynomial(middleUnder, x - 1);
}

/** erfc(x) for an x from 1.25 on */
function largePart(x: number, end: number): number {
	const s = 1 / (x * x);
	const ratio = x < end ? polynomial(largeOver, s) / polynomial(largeUnder, s) : polynomial(hugeOver, s) / polynomial(hugeUnder, s);
	number[0] = x;
	words[0] = 0;
	const z = number[0]!;
	return (exp(-z * z - 0.5625) * exp((z - x) * (z + x) + ratio)) / x;
}

export function erf(x: number): number {
	const size = Math.abs(x);
	if (size < 0.84375) {
		if (size < 2 ** -1015) return 0.0625 * (16 * x + 16 * 0.1283791670955126 * x);
		return size < 2 ** -28 ? x + 0.1283791670955126 * x : x + x * smallPart(x);
	}
	if (Number.isNaN(x)) return x;
	let result = 1;
	if (size < 1.25) result = ERF_OF_1 + middlePart(size);
	else if (size < 6) result = 1 - largePart(size, 2.8571434020996094);
	return x < 0 ? -result : result;
}

export function erfc(x: number): number {
	const size = Math.abs(x);
	if (size < 0.84375) {
		if (size < 2 ** -56) return 1 - x;
		const y = smallPart(x);
		return x < 0.25 ? 1 - (x + x * y) : 0.5 - (x * y + (x - 0.5));
	}
	if (Number.isNaN(x)) return x;
	if (size < 1.25) return x > 0 ? 1 - ERF_OF_1 - middlePart(size) : 1 + (ERF_OF_1 + middlePart(size));
	if (x < -6) return 2;
	if (size >= 28) return 0;
	const rest = largePart(size, 2.8571414947509766);
	return x > 0 ? rest : 2 - rest;
}
