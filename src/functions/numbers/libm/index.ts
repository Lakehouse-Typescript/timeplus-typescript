/**
 * The mathematical functions of Proton.
 *
 * exp, exp2, exp10, log, log2, pow, lgamma, tanh and sigmoid have all its bits. The others come from the C library of the machine there, so that
 * their last digit depends on the system; here they are the double next to the true value, or nearly always so.
 */
import { exp, exp2 } from "../../../common/exp.ts";

export { exp, exp2 } from "../../../common/exp.ts";
export { log, log2 } from "../../../common/log.ts";
export { pow } from "../../../common/pow.ts";
export { erf, erfc } from "./error-function.ts";
export { lgamma, tgamma } from "./gamma.ts";
export { acosh, asinh, cosh, log10, sinh } from "./hyperbolic.ts";
export { acos, asin, atan, atan2, cos, hypot, sin, tan } from "./trigonometry.ts";
export const { atanh, cbrt, log1p, sqrt } = Math;

/** Powers of ten from 1e-323 to 1e308. */
const powersOfTen = Float64Array.from({ length: 632 }, (_, i) => Number(`1e${i - 323}`));

export function exp10(x: number): number {
	const whole = Math.trunc(x);
	if (whole > 308) return Number.POSITIVE_INFINITY;
	if (whole < -323) return 0;
	return exp2(3.321928094887362 * (x - whole)) * powersOfTen[whole + 323]!;
}

export function sigmoid(x: number): number {
	return 1 / (1 + exp(-x));
}

export function tanh(x: number): number {
	return 2 / (1 + exp(-2 * x)) - 1;
}
