import { expTable } from "./exp-table.ts";

const tableNumbers = new Float64Array(expTable.buffer);
const tableWords = new Uint32Array(expTable.buffer);

const number = new Float64Array(1);
const words = new Uint32Array(number.buffer);

const STEPS_PER_UNIT = Math.LOG2E * 128;
/** -ln(2) / 128 in two parts. */
const STEP_HIGH = -0.005415212348111709;
const STEP_LOW = -1.2864023111638346e-14;
/** Adding it rounds a number to an integer, which is then in the low bits. */
const SHIFT = 6755399441055744;
const C2 = 0.49999999999996786;
const C3 = 0.16666666666665886;
const C4 = 0.0416666808410674;
const C5 = 0.008333335853059549;

/** The same for steps of 1 / 128. */
const SHIFT2 = 52776558133248;
const D1 = Math.LN2;
const D2 = 0.24022650695909065;
const D3 = 0.0555041086686087;
const D4 = 0.009618131975721055;
const D5 = 0.0013332074570119598;

/** Puts the last steps together where the result is close to the largest or smallest numbers. */
function nearTheEnds(rest: number, high: number, low: number, isLarge: boolean): number {
	words[0] = low;
	if (isLarge) {
		words[1] = high - (1009 << 20);
		return 2 ** 1009 * (number[0]! + number[0]! * rest);
	}
	words[1] = high + (1022 << 20);
	const scale = number[0]!;
	let result = scale + scale * rest;
	if (result < 1) {
		const lost = scale - result + scale * rest;
		const sum = 1 + result;
		result = sum + (1 - sum + result + lost) - 1;
	}
	return 2 ** -1022 * result;
}

/**
 * e ** x with the very same bits as in Proton (the exp of musl). `Math.exp` can differ in the last one.
 * `tail` is a tiny number to add to x, for an x that is known more exactly.
 */
export function exp(x: number, tail = 0): number {
	const size = Math.abs(x);
	if (!(size < 1024)) return Number.isNaN(x) ? x : x > 0 ? Number.POSITIVE_INFINITY : 0;
	if (size < 2 ** -54) return 1 + x;
	number[0] = STEPS_PER_UNIT * x + SHIFT;
	const steps = words[0]! | 0;
	const whole = number[0]! - SHIFT;
	const r = x + whole * STEP_HIGH + whole * STEP_LOW + tail;
	const place = 2 * (steps & 127);
	const square = r * r;
	const rest = tableNumbers[place]! + r + square * (C2 + r * C3) + square * square * (C4 + r * C5);
	const low = tableWords[2 * place + 2]!;
	const high = tableWords[2 * place + 3]! + (steps << 13);
	if (size >= 512) return nearTheEnds(rest, high, low, steps >= 0);
	words[0] = low;
	words[1] = high;
	return number[0]! + number[0]! * rest;
}

/** 2 ** x with the very same bits as in Proton (the exp2 of musl). */
export function exp2(x: number): number {
	const size = Math.abs(x);
	if (!(size < 1024 || (x < 0 && x > -1075))) return Number.isNaN(x) ? x : x > 0 ? Number.POSITIVE_INFINITY : 0;
	if (size < 2 ** -54) return 1 + x;
	number[0] = x + SHIFT2;
	const steps = words[0]! | 0;
	const r = x - (number[0]! - SHIFT2);
	const place = 2 * (steps & 127);
	const square = r * r;
	const rest = tableNumbers[place]! + r * D1 + square * (D2 + r * D3) + square * square * (D4 + r * D5);
	const low = tableWords[2 * place + 2]!;
	const high = tableWords[2 * place + 3]! + (steps << 13);
	if (size > 928) return nearTheEnds(rest, high, low, steps >= 0);
	words[0] = low;
	words[1] = high;
	return number[0]! + number[0]! * rest;
}
