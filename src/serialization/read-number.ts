import { bytesToString } from "../common/bstr.ts";
import type { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { endOfInput, matchAnyCase, nextBytes, tryByte } from "./read-text.ts";

/** A whole number: exact as a JavaScript number, or else a bigint. */
export type Whole = number | bigint;

function wrong(strict: boolean, message: string): undefined {
	if (strict) throw new DbError("CANNOT_PARSE_NUMBER", message);
	return undefined;
}

/** Reads digits, which may be none; gives 0 for no digits. */
function readDigits(input: ByteReader): Whole {
	const { bytes, end } = input;
	const start = input.position;
	let at = start;
	let value = 0;
	while (at < end) {
		const digit = bytes[at]! - 48;
		if (digit < 0 || digit > 9) break;
		value = value * 10 + digit;
		at++;
	}
	input.position = at;
	return at - start <= 15 ? value : BigInt(bytesToString(bytes, start, at));
}

/**
 * The quick way to read an integer: a `-` only for signed types, then digits. A zero in front ends the number, and no digits at all are 0.
 * The caller cuts numbers that are too large to the width of the type.
 */
export function readIntegerQuick(input: ByteReader, signed: boolean): Whole {
	const { bytes, end } = input;
	let at = input.position;
	if (at >= end) endOfInput();
	const negative = signed && bytes[at] === 45;
	if (negative) {
		at = ++input.position;
		if (at >= end) endOfInput();
	}
	if (bytes[at] === 48) {
		input.position = at + 1;
		return 0;
	}
	const value = readDigits(input);
	return negative ? -value : value;
}

/** Reads an integer with an optional sign. */
export function readInteger(input: ByteReader, signed: boolean, strict: boolean): Whole | undefined {
	if (input.atEnd) return strict ? endOfInput() : undefined;
	const { bytes } = input;
	let sign = 0;
	for (;;) {
		const byte = input.position < input.end ? bytes[input.position] : -1;
		if (byte !== 43 && byte !== 45) break;
		if (sign !== 0) return wrong(strict, "Cannot parse number with multiple sign (+/-) characters");
		if (byte === 45 && !signed) return wrong(strict, "Unsigned type must not contain '-' symbol");
		sign = byte;
		input.position++;
	}
	const start = input.position;
	const value = readDigits(input);
	if (sign !== 0 && input.position === start) {
		return wrong(strict, "Cannot parse number with a sign character but without any numeric character");
	}
	return sign === 45 ? -value : value;
}

/** True if a number fits an integer type. */
export function fitsInteger(value: Whole, bits: number, signed: boolean): boolean {
	if (typeof value === "number") {
		if (bits > 53) return signed || value >= 0;
		const limit = 2 ** (signed ? bits - 1 : bits);
		return value < limit && value >= (signed ? -limit : 0);
	}
	return value === (signed ? BigInt.asIntN(bits, value) : BigInt.asUintN(bits, value));
}

/** Like {@link readInteger}, but numbers that do not fit the type are errors, too. */
export function readIntegerChecked(input: ByteReader, bits: number, signed: boolean): Whole | undefined {
	const value = readInteger(input, signed, false);
	return value !== undefined && fitsInteger(value, bits, signed) ? value : undefined;
}

/** A power of ten as C++ has it in a `long double`: 64 bits of precision, split into two numbers. */
interface Power {
	readonly high: number;
	readonly low: number;
	/** The same number is `digits * 2^exponent`. */
	readonly digits: bigint;
	readonly exponent: number;
}

const minPower = -323;
const maxPower = 308;
const powers: (Power | undefined)[] = new Array(maxPower - minPower + 1);

function bitLength(value: bigint): number {
	return value.toString(2).length;
}

/** `value / 2^shift` rounded to the nearest integer, and to the even one if there are two. */
function roundShift(value: bigint, shift: number): bigint {
	if (shift <= 0) return value << BigInt(-shift);
	const by = BigInt(shift);
	const quotient = value >> by;
	const rest = value - (quotient << by);
	const half = 1n << (by - 1n);
	return rest > half || (rest === half && (quotient & 1n) === 1n) ? quotient + 1n : quotient;
}

function powerOfTen(exponent: number): Power {
	const known = powers[exponent - minPower];
	if (known) return known;
	let digits: bigint;
	let shift: number;
	if (exponent >= 0) {
		const exact = 10n ** BigInt(exponent);
		shift = Math.max(0, bitLength(exact) - 64);
		digits = roundShift(exact, shift);
	} else {
		const divisor = 10n ** BigInt(-exponent);
		const scale = bitLength(divisor) + 70;
		const quotient = (1n << BigInt(scale)) / divisor; // cut far behind the 64 bits
		const cut = bitLength(quotient) - 64;
		digits = roundShift(quotient, cut);
		shift = cut - scale;
	}
	// In the table of Proton every 20th power is written without the suffix for `long double`.
	const isDouble = exponent >= -70 && exponent <= 290 && (((exponent - 10) % 20) + 20) % 20 === 0;
	if (isDouble) digits = BigInt(Number(digits));
	const high = Number(digits);
	const factor = 2 ** shift;
	const power = { high: high * factor, low: Number(digits - BigInt(high)) * factor, digits, exponent: shift };
	powers[exponent - minPower] = power;
	return power;
}

/** The product of an integer of 64 bits and a power of ten, rounded first to 64 bits and then to a float. */
function multiplyExactly(value: bigint, exponent: number, single: boolean): number {
	const power = powerOfTen(exponent);
	let digits = value * power.digits;
	let shift = power.exponent;
	const excess = bitLength(digits) - 64;
	if (excess > 0) {
		digits = roundShift(digits, excess);
		shift += excess;
	}
	const unit = Math.max(bitLength(digits) + shift - (single ? 24 : 53), single ? -149 : -1074);
	digits = roundShift(digits, unit - shift);
	const result = Number(digits) * 2 ** unit;
	return single ? Math.fround(result) : result;
}

const splitter = 134217729;

/** `(high + low) * 10^exponent` in the way of `multiplyExactly`, but fast where the result is clear. */
function scale(high: number, low: number, exponent: number, single: boolean): number {
	if (exponent < minPower) return 0;
	if (exponent > maxPower) return high * Number.POSITIVE_INFINITY;
	if (high === 0) return 0;
	if (exponent > -290 && exponent < 280) {
		const power = powerOfTen(exponent);
		const product = high * power.high;
		let t = splitter * high;
		const a1 = t - (t - high);
		const a2 = high - a1;
		t = splitter * power.high;
		const b1 = t - (t - power.high);
		const b2 = power.high - b1;
		const error = a1 * b1 - product + a1 * b2 + a2 * b1 + a2 * b2 + (high * power.low + low * power.high);
		const result = product + error;
		const rest = error - (result - product);
		if (single) {
			const rounded = Math.fround(result);
			if (rounded > 1.2e-38 && Math.fround(result * (1 + 4e-16)) === rounded && Math.fround(result * (1 - 4e-16)) === rounded) {
				return rounded;
			}
		} else if (result + rest * 1.001 === result) return result;
	}
	return multiplyExactly(BigInt(high) + BigInt(low), exponent, single);
}

/** What {@link readSignificant} read: the sum of both numbers is exact. */
let significantHigh = 0;
let significantLow = 0;
const smallPowers = [1, 10, 100, 1000, 10000];

/** Reads digits, of which 19 count. Gives how many there were. */
function readSignificant(input: ByteReader): number {
	const { bytes, end } = input;
	const start = input.position;
	let at = start;
	let value = 0;
	const middle = Math.min(end, start + 15);
	while (at < middle) {
		const digit = bytes[at]! - 48;
		if (digit < 0 || digit > 9) break;
		value = value * 10 + digit;
		at++;
	}
	significantHigh = value;
	significantLow = 0;
	if (at === start + 15 && at < end) {
		let rest = 0;
		const last = Math.min(end, start + 19);
		while (at < last) {
			const digit = bytes[at]! - 48;
			if (digit < 0 || digit > 9) break;
			rest = rest * 10 + digit;
			at++;
		}
		const factor = smallPowers[at - start - 15]!;
		const upper = Math.floor(value / 67108864);
		const large = upper * factor * 67108864;
		const small = (value - upper * 67108864) * factor + rest;
		significantHigh = large + small;
		significantLow = small - (significantHigh - large);
		while (at < end && bytes[at]! >= 48 && bytes[at]! <= 57) at++;
	}
	input.position = at;
	return at - start;
}

function readWord(input: ByteReader, negative: boolean, strict: boolean): number | undefined {
	if ((input.peek() | 32) === 105) {
		let ok = matchAnyCase(input, "inf");
		const next = input.peek();
		if (ok && ((next >= 48 && next <= 57) || (next >= 65 && next <= 90) || (next >= 97 && next <= 122) || next === 95)) {
			ok = matchAnyCase(input, "inity");
		}
		if (ok) return negative ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
		if (strict) throw new DbError("CANNOT_PARSE_INPUT_ASSERTION_FAILED", "Cannot parse infinity.");
		return undefined;
	}
	if (matchAnyCase(input, "nan")) return Number.NaN;
	if (strict) throw new DbError("CANNOT_PARSE_INPUT_ASSERTION_FAILED", "Cannot parse NaN.");
	return undefined;
}

/** True if the last number that {@link readFloat} read had a point or an exponent. */
export let hadFraction = false;

/**
 * Reads a float the way Proton does unless `precise_float_parsing` is set. The result can be off by one unit of the last digit, and it is off in
 * the same cases. Text that is not a number gives 0 and is left where it is.
 */
export function readFloat(input: ByteReader, single: boolean, strict: boolean, allowExponent = true): number | undefined {
	hadFraction = false;
	const wrongFloat = (message: string) => wrong(strict, `Cannot read floating point value${message}`);
	if (input.atEnd) return wrongFloat("");
	let negative = false;
	const first = input.peek();
	if (first === 45) {
		negative = true;
		input.position++;
	} else if (first === 43) input.position++;
	const start = input.position;

	const whole = readSignificant(input);
	let value: number;
	if (whole > 19) value = scale(significantHigh, significantLow, whole - 19, single);
	else {
		value = single ? Math.fround(significantHigh) : significantHigh;
		if (whole > 0 && input.peek() < 46) return negative ? -value : value;
	}
	if (tryByte(input, 46)) {
		hadFraction = true;
		const afterPoint = input.position;
		while (input.peek() === 48) input.position++;
		const zeros = input.position - afterPoint;
		const count = readSignificant(input);
		if (significantHigh !== 0) {
			value += scale(significantHigh, significantLow, -Math.min(count, 19) - zeros, single);
			if (single) value = Math.fround(value);
		}
	}
	if (allowExponent && (input.peek() | 32) === 101) {
		hadFraction = true;
		input.position++;
		if (input.atEnd) return wrongFloat(": nothing after exponent");
		const sign = input.peek();
		if (sign === 45 || sign === 43) input.position++;
		let exponent = 0;
		for (let i = 0; input.peek() >= 48 && input.peek() <= 57; i++) {
			const digit = input.u8() - 48;
			if (i < 4) exponent = exponent * 10 + digit;
		}
		if (sign === 45) exponent = -exponent;
		if (exponent !== 0) {
			let factor = exponent < minPower ? 0 : exponent > maxPower ? Number.POSITIVE_INFINITY : powerOfTen(exponent).high;
			if (single) factor = Math.fround(factor);
			value = single ? Math.fround(value * factor) : value * factor;
		}
	}
	if (input.position === start) {
		if (input.atEnd) return wrongFloat(": no digits read");
		if (input.peek() === 43) {
			input.position++;
			if (input.atEnd) return wrongFloat(": nothing after plus sign");
			if (negative) return wrongFloat(": plus after minus sign");
		}
		const letter = input.peek() | 32;
		if (letter === 105 || letter === 110) return readWord(input, negative, strict);
	}
	return negative ? -value : value;
}

/** Reads the nearest float, for `precise_float_parsing`. */
export function readFloatPrecisely(input: ByteReader, single: boolean, strict: boolean): number | undefined {
	const { bytes, end } = input;
	const start = input.position;
	const digitsFrom = (from: number): number => {
		let at = from;
		while (at < end && bytes[at]! >= 48 && bytes[at]! <= 57) at++;
		return at;
	};
	const fail = () => wrong(strict, `Cannot read floating point value here: ${nextBytes(input, input.remaining)}`);
	const signed = start < end && bytes[start] === 45 ? start + 1 : start;
	let at = digitsFrom(signed);
	let count = at - signed;
	if (at < end && bytes[at] === 46) {
		const fraction = digitsFrom(at + 1);
		count += fraction - at - 1;
		at = fraction;
	}
	if (count === 0) {
		input.position = signed;
		let value: number | undefined;
		if (matchAnyCase(input, "nan")) value = Number.NaN;
		else {
			input.position = signed;
			if (matchAnyCase(input, "inf")) {
				value = Number.POSITIVE_INFINITY;
				const short = input.position;
				if (!matchAnyCase(input, "inity")) input.position = short;
			}
		}
		if (value !== undefined) return signed > start ? -value : value;
		input.position = start;
		return fail();
	}
	if (at < end && (bytes[at]! | 32) === 101) {
		const digitsStart = at + 1 < end && (bytes[at + 1] === 43 || bytes[at + 1] === 45) ? at + 2 : at + 1;
		const exponentEnd = digitsFrom(digitsStart);
		if (exponentEnd > digitsStart) at = exponentEnd;
	}
	const value = Number(bytesToString(bytes, start, at));
	const result = single ? Math.fround(value) : value;
	input.position = at;
	return result;
}

const nativeDigits = (precision: number): number => (precision <= 9 ? 9 : precision <= 18 ? 18 : precision <= 38 ? 38 : 76);

/** `value * 10^power` that stays a number while it is exact. */
function shiftLeft(value: Whole, power: number): Whole {
	if (power === 0 || value === 0) return value;
	if (typeof value === "number") {
		if (power <= 15) {
			const result = value * 10 ** power;
			if (Math.abs(result) <= Number.MAX_SAFE_INTEGER) return result;
		}
		return BigInt(value) * 10n ** BigInt(power);
	}
	return value * 10n ** BigInt(power);
}

/** Reads a decimal number and gives its value without the point. With `digitsOnly` anything else behind it is an error. */
export function readDecimal(
	input: ByteReader,
	precision: number,
	resultScale: number,
	strict: boolean,
	digitsOnly = false,
): Whole | undefined {
	if (input.atEnd) return strict ? endOfInput() : undefined;
	const { bytes, end } = input;
	let value: Whole = 0;
	let digits = 0;
	let exponent = 0;
	let places = 0;
	let leadingZeros = true;
	let afterPoint = false;
	const sign = input.peek();
	if (sign === 45 || sign === 43) input.position++;
	for (; input.position < end; input.position++) {
		const byte = bytes[input.position]!;
		if (byte >= 48 && byte <= 57) {
			if (byte === 48) {
				if (leadingZeros) continue;
				if (afterPoint) {
					places++; // counts only if another digit follows
					continue;
				}
			}
			leadingZeros = false;
			places++;
			if (digits + places > precision) {
				if (afterPoint) continue; // what does not fit behind the point is cut
				if (strict) {
					throw new DbError("ARGUMENT_OUT_OF_BOUND", `Too many digits (${digits + places} > ${precision}) in decimal value`);
				}
				return undefined;
			}
			digits += places;
			if (afterPoint) exponent -= places;
			if (typeof value === "number" && digits <= 15) value = value * 10 ** places + byte - 48;
			else value = BigInt(value) * 10n ** BigInt(places) + BigInt(byte - 48);
			places = 0;
		} else if (byte === 46) {
			afterPoint = true;
			leadingZeros = false;
		} else if (byte === 101 || byte === 69) {
			input.position++;
			const addition = readIntegerChecked(input, 32, true);
			if (addition === undefined) return wrong(strict, "Cannot parse exponent while reading decimal");
			exponent += Number(addition);
			break;
		} else {
			if (digitsOnly) return wrong(strict, "Unexpected symbol while reading decimal");
			break;
		}
	}
	if (sign === 45) value = -value;
	if (digits + exponent > precision - resultScale) {
		if (!strict) return undefined;
		throw new DbError(
			"ARGUMENT_OUT_OF_BOUND",
			`Decimal value is too big: ${digits} digits were read: '${value}'e${exponent}. Expected to read decimal with scale ${resultScale} and precision ${precision}`,
		);
	}
	if (resultScale + exponent >= 0) return shiftLeft(value, resultScale + exponent);
	const cut = -exponent - resultScale;
	if (cut >= nativeDigits(precision)) return 0;
	return typeof value === "number" ? Math.trunc(value / 10 ** cut) : value / 10n ** BigInt(cut);
}
