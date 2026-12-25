/**
 * Hyperbolic functions, their inverses and log10, after fdlibm:
 * Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved. Developed at SunPro, a Sun Microsystems, Inc. business.
 * Permission to use, copy, modify, and distribute this software is freely granted, provided that this notice is preserved.
 */
import { exp } from "../../../common/exp.ts";
import { log } from "../../../common/log.ts";

const number = new Float64Array(1);
const words = new Int32Array(number.buffer);

const LN2_HIGH = 0.6931471803691238;
const LN2_LOW = 1.9082149292705877e-10;

/** e ** x - 1 for an x from 0 to 22. */
function expm1(x: number): number {
	if (x < 2 ** -54) return x;
	let power = 0;
	if (x >= 0.3465735912322998) power = x < 1.0397205352783203 ? 1 : Math.trunc(Math.LOG2E * x + 0.5);
	const high = x - power * LN2_HIGH;
	const low = power * LN2_LOW;
	const r = high - low;
	const lost = high - r - low;
	const half = 0.5 * r;
	const square = r * half;
	const square2 = square * square;
	const first = 1 + square * -0.03333333333333313;
	const second = 0.0015873015872548146 + square * -7.93650757867488e-5;
	const third = 4.008217827329362e-6 + square * -2.0109921818362437e-7;
	const series = first + square2 * second + square2 * square2 * third;
	const t = 3 - series * half;
	const part = square * ((series - t) / (6 - r * t));
	if (power === 0) return r - (r * part - square);
	const e = r * (part - lost) - lost - square;
	if (power === 1) return r < -0.25 ? -2 * (e - (r + 0.5)) : 1 + 2 * (r - e);
	const small = 2 ** -power;
	return (power < 20 ? 1 - small - (e - r) : r - (e + small) + 1) * 2 ** power;
}

/** e ** size / 2 for a size from 22 on. */
function halfExp(size: number): number {
	if (size < 709.7822265625) return 0.5 * exp(size);
	const root = exp(0.5 * size);
	return 0.5 * root * root;
}

export function sinh(x: number): number {
	const size = Math.abs(x);
	if (!(size >= 2 ** -28)) return x;
	const half = x < 0 ? -0.5 : 0.5;
	if (size >= 22) return x < 0 ? -halfExp(size) : halfExp(size);
	const t = expm1(size);
	return size < 1 ? half * (2 * t - (t * t) / (t + 1)) : half * (t + t / (t + 1));
}

export function cosh(x: number): number {
	const size = Math.abs(x);
	if (size >= 22) return halfExp(size);
	if (size < 0.3465735912322998) {
		const t = expm1(size);
		const w = 1 + t;
		return 1 + (t * t) / (w + w);
	}
	const t = exp(size);
	return 0.5 * t + 0.5 / t;
}

export function asinh(x: number): number {
	const size = Math.abs(x);
	if (!(size >= 2 ** -28 && size < Number.POSITIVE_INFINITY)) return x;
	const square = size * size;
	let result: number;
	if (size > 2 ** 28) result = log(size) + Math.LN2;
	else if (size > 2) result = log(2 * size + 1 / (Math.sqrt(square + 1) + size));
	else result = Math.log1p(size + square / (1 + Math.sqrt(1 + square)));
	return x < 0 ? -result : result;
}

export function acosh(x: number): number {
	if (x >= 2 ** 28) return log(x) + Math.LN2;
	if (x > 2) return log(2 * x - 1 / (x + Math.sqrt(x * x - 1)));
	if (!(x >= 1)) return Number.NaN;
	const t = x - 1;
	return Math.log1p(t + Math.sqrt(2 * t + t * t));
}

export function log10(x: number): number {
	if (!(x > 0 && x < Number.POSITIVE_INFINITY)) return log(x);
	const isTiny = x < 2 ** -1022;
	number[0] = isTiny ? x * 2 ** 54 : x;
	const top = words[1]!;
	const power = (top >> 20) - 1023;
	const whole = power < 0 ? power + 1 : power;
	words[1] = (top & 0xfffff) | ((power < 0 ? 0x3fe : 0x3ff) << 20);
	const y = isTiny ? whole - 54 : whole;
	return y * 3.694239077158931e-13 + Math.LOG10E * log(number[0]!) + y * 0.30102999566361177;
}
