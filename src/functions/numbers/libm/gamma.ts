import { log } from "../../../common/log.ts";
import { pow } from "../../../common/pow.ts";
import { lostOf, sin } from "./trigonometry.ts";

type Coefficients = readonly number[];

/** Value of a polynomial whose first coefficient is that of x ** 0. */
function polynomial(coefficients: Coefficients, x: number): number {
	let sum = coefficients.at(-1)!;
	for (let i = coefficients.length - 2; i >= 0; i--) sum = coefficients[i]! + x * sum;
	return sum;
}

/** Where the gamma function has its minimum between 1 and 2, and the logarithm there. */
const LOWEST = 1.4616321449683622;
const LOG_OF_LOWEST = -0.12148629053584961;
const LOG_OF_LOWEST_REST = -3.638676997039505e-18;

const nearTwo: readonly Coefficients[] = [
	[0.07721566490153287, 0.06735230105312927, 0.007385550860814029, 0.0011927076318336207, 0.00022086279071390839, 2.5214456545125733e-5],
	[0.3224670334241136, 0.020580808432516733, 0.0028905138367341563, 0.0005100697921535113, 0.00010801156724758394, 4.4864094961891516e-5],
];
const nearLowest: readonly Coefficients[] = [
	[0.48383612272381005, -0.032788541075985965, 0.006100538702462913, -0.0014034646998923284, 0.00031563207090362595],
	[-0.1475877229945939, 0.01797067508118204, -0.0036845201678113826, 0.000881081882437654, -0.00031275416837512086],
	[0.06462494023913339, -0.010314224129834144, 0.0022596478090061247, -0.0005385953053567405, 0.0003355291926355191],
];
const nearOneOver: Coefficients = [
	-0.07721566490153287, 0.6328270640250934, 1.4549225013723477, 0.9777175279633727, 0.22896372806469245, 0.013381091853678766,
];
const nearOneUnder: Coefficients = [
	1, 2.4559779371304113, 2.128489763798934, 0.7692851504566728, 0.10422264559336913, 0.003217092422824239,
];
const fromTwoOver: Coefficients = [
	-0.07721566490153287, 0.21498241596060885, 0.325778796408931, 0.14635047265246445, 0.02664227030336386, 0.0018402845140733772,
	3.194753265841009e-5,
];
const fromTwoUnder: Coefficients = [
	1, 1.3920053346762105, 0.7219355475671381, 0.17193386563280308, 0.01864591917156529, 0.0007779424963818936, 7.326684307446256e-6,
];
const fromEight: Coefficients = [
	0.08333333333333297, -0.0027777777772877554, 0.0007936505586430196, -0.00059518755745034, 0.0008363399189962821, -0.0016309293409657527,
];

/** log(gamma(2 - y)) */
function belowTwo(y: number): number {
	const z = y * y;
	return y * polynomial(nearTwo[0]!, z) + z * polynomial(nearTwo[1]!, z) - 0.5 * y;
}

/** log(gamma(LOWEST + y)) */
function aroundLowest(y: number): number {
	const z = y * y;
	const w = z * y;
	const last = polynomial(nearLowest[1]!, w) + y * polynomial(nearLowest[2]!, w);
	return LOG_OF_LOWEST + (z * polynomial(nearLowest[0]!, w) - (LOG_OF_LOWEST_REST - w * last));
}

/** log(gamma(1 + y)) */
function aboveOne(y: number): number {
	return -0.5 * y + (y * polynomial(nearOneOver, y)) / polynomial(nearOneUnder, y);
}

/** log(gamma(x)) for a positive x */
function positiveLgamma(x: number): number {
	if (x === 1 || x === 2) return 0;
	if (x < 0.9000000953674316) {
		const r = -log(x);
		if (x >= 0.7315998077392578) return r + belowTwo(1 - x);
		return r + (x >= 0.23163998126983643 ? aroundLowest(x - (LOWEST - 1)) : aboveOne(x));
	}
	if (x < 2) {
		if (x >= 1.7316312789916992) return belowTwo(2 - x);
		return x >= 1.2316322326660156 ? aroundLowest(x - LOWEST) : aboveOne(x - 1);
	}
	if (x < 8) {
		const whole = Math.trunc(x);
		const y = x - whole;
		const r = 0.5 * y + (y * polynomial(fromTwoOver, y)) / polynomial(fromTwoUnder, y);
		if (whole === 2) return r;
		let product = 1;
		for (let i = whole - 1; i >= 2; i--) product *= y + i;
		return r + log(product);
	}
	if (x >= 2 ** 58) return x * (log(x) - 1);
	const z = 1 / x;
	return (x - 0.5) * (log(x) - 1) + (0.4189385332046727 + z * polynomial(fromEight, z * z));
}

/**
 * Logarithm of the absolute value of the gamma function with the bits of Proton, whose musl has it from fdlibm:
 * Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved. Developed at SunSoft, a Sun Microsystems, Inc. business.
 * Permission to use, copy, modify, and distribute this software is freely granted, provided that this notice is preserved.
 */
export function lgamma(x: number): number {
	const size = Math.abs(x);
	if (!(size < Number.POSITIVE_INFINITY)) return x * x;
	if (size < 2 ** -70) return -log(size);
	if (x > 0) return positiveLgamma(x);
	const sine = Math.abs(sin(Math.PI * size));
	if (sine === 0) return Number.POSITIVE_INFINITY;
	return log(Math.PI / (sine * size)) - positiveLgamma(size);
}

/** Factorials up to 170!, each as the double next to it. */
const factorials: number[] = [];
for (let n = 0n, product = 1n; n <= 170n; product *= ++n) factorials.push(Number(product));

/** 2 * pi and 1 / e, in two parts. */
const TWO_PI = 2 * Math.PI;
const TWO_PI_LOW = 2.4492935982947064e-16;
const INVERSE_E = 0.36787944117144233;
const INVERSE_E_LOW = -1.2428753672788363e-17;

/** The series of Stirling for the logarithm, in 1 / x ** 2. */
const stirling: Coefficients = [1 / 12, -1 / 360, 1 / 1260, -1 / 1680, 1 / 1188, -691 / 360360, 1 / 156];

/** gamma(x + low) for an x from 13 on: a number, and how much of itself is to be added. */
function largeGamma(x: number, low: number): [number, number] {
	const z = 1 / x;
	const base = x * INVERSE_E;
	const baseLow = lostOf(x, INVERSE_E, base) + x * INVERSE_E_LOW;
	const root = Math.sqrt(TWO_PI * z);
	const square = root * root;
	const product = square * x;
	const rootRest = TWO_PI - product - lostOf(square, x, product) - lostOf(root, root, square) * x + TWO_PI_LOW;
	const rest = Math.expm1(z * polynomial(stirling, z * z)) + (x * baseLow) / base + rootRest / (2 * TWO_PI) + low * (log(x) - 0.5 * z);
	return [pow(base, x) * root, rest];
}

/** The gamma function. Nearly all results are less than two units of the last digit from the true value. */
export function tgamma(x: number): number {
	if (x === Number.NEGATIVE_INFINITY) return Number.NaN;
	if (Number.isInteger(x)) return x > 0 ? (factorials[x - 1] ?? Number.POSITIVE_INFINITY) : x === 0 ? 1 / x : Number.NaN;
	if (Math.abs(x) < 2 ** -54) return 1 / x;
	if (x > 171.7) return Number.POSITIVE_INFINITY;
	if (x > 171) return (x - 1) * tgamma(x - 1);
	if (x >= 13) {
		const [value, rest] = largeGamma(x, 0);
		return value + value * rest;
	}
	if (x < -20) {
		if (x < -184) return Math.floor(x) % 2 === 0 ? 0 : -0;
		if (x < -170) return tgamma(x + 15) / productFrom(x, 15)[0];
		const size = -x;
		const [value, rest] = largeGamma(size, 0);
		const part = size - Math.round(size);
		const sine = Math.round(size) % 2 === 0 ? sin(Math.PI * part) : -sin(Math.PI * part);
		return -Math.PI / (size * sine * (value + value * rest));
	}
	if (Number.isNaN(x)) return x;
	const steps = Math.ceil(13 - x);
	const large = x + steps;
	const [value, rest] = largeGamma(large, x - (large - steps));
	const [product, low] = productFrom(x, steps);
	const quotient = value / product;
	return quotient + quotient * (rest - low / product);
}

/** x * (x + 1) * … with so many factors, in two parts. */
function productFrom(x: number, count: number): [number, number] {
	let high = x;
	let low = 0;
	for (let i = 1; i < count; i++) {
		const factor = x + i;
		const rounded = factor - x;
		const factorLow = x - (factor - rounded) + (i - rounded);
		const product = high * factor;
		low = lostOf(high, factor, product) + high * factorLow + low * factor;
		high = product + low;
		low += product - high;
	}
	return [high, low];
}
