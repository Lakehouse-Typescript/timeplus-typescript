/**
 * Doubles as the JSON parsers of Proton write them. Both find the digits with Grisu2 by Florian Loitsch, which now and then gives one digit more
 * than are needed.
 */

/** A number `f * 2^e`. */
interface Scaled {
	readonly f: bigint;
	readonly e: number;
}

const bits64 = 64n;
const mask64 = (1n << bits64) - 1n;

function normalize({ f, e }: Scaled): Scaled {
	const shift = 64 - f.toString(2).length;
	return { f: f << BigInt(shift), e: e - shift };
}

/** The upper half of the product, rounded. */
const multiply = (a: Scaled, b: Scaled): Scaled => ({ f: (a.f * b.f + (1n << 63n)) >> bits64, e: a.e + b.e + 64 });

const leastPower = -300;
const powerStep = 8;

/** Powers of ten with 64 digits, from 10^-300 on in steps of 8. */
const powers: (Scaled & { readonly k: number })[] = [];

function power(index: number): Scaled & { readonly k: number } {
	const k = leastPower + index * powerStep;
	const known = powers[index];
	if (known) return known;
	const ten = 10n ** BigInt(Math.abs(k));
	const length = ten.toString(2).length;
	let f: bigint;
	let e: number;
	if (k >= 0) {
		e = length - 64;
		f = e <= 0 ? ten << BigInt(-e) : (ten + (1n << BigInt(e - 1))) >> BigInt(e);
	} else {
		e = -(length + 63);
		f = ((1n << BigInt(-e + 1)) / ten + 1n) >> 1n;
		if (f > mask64) {
			e++;
			f = ((1n << BigInt(-e + 1)) / ten + 1n) >> 1n;
		}
	}
	powers[index] = { f, e, k };
	return powers[index]!;
}

const double = new Float64Array(1);
const doubleBits = new BigUint64Array(double.buffer);

/**
 * Digits and the power of ten of the last one, for a number above 0.
 * The tolerant parser does not bring the last digit nearer to the value if it is the ninth or a later one behind the whole part.
 */
function findDigits(value: number, tolerant: boolean): { digits: number[]; exponent: number } {
	double[0] = value;
	const bits = doubleBits[0]!;
	const biased = Number(bits >> 52n);
	const fraction = bits & ((1n << 52n) - 1n);
	const v: Scaled = biased === 0 ? { f: fraction, e: -1074 } : { f: fraction | (1n << 52n), e: biased - 1075 };
	const upper = normalize({ f: 2n * v.f + 1n, e: v.e - 1 });
	const below: Scaled = fraction === 0n && biased > 1 ? { f: 4n * v.f - 1n, e: v.e - 2 } : { f: 2n * v.f - 1n, e: v.e - 1 };
	const lower: Scaled = { f: below.f << BigInt(below.e - upper.e), e: upper.e };

	const distance = -61 - upper.e;
	const k = Math.trunc((distance * 78913) / 2 ** 18) + (distance > 0 ? 1 : 0);
	const cached = power(Math.trunc((-leastPower + k + powerStep - 1) / powerStep));
	const middle = multiply(normalize(v), cached);
	const least = multiply(lower, cached).f + 1n;
	const { f, e } = multiply(upper, cached);
	const most = f - 1n;

	let delta = most - least;
	let toMiddle = most - middle.f;
	const shift = BigInt(-e);
	const one = 1n << shift;
	let whole = Number(most >> shift);
	let rest = most & (one - 1n);
	let exponent = -cached.k;
	const digits: number[] = [];
	/** Brings the last digit nearer to the value. */
	const round = (left: bigint, unit: bigint) => {
		while (left < toMiddle && delta - left >= unit && (left + unit < toMiddle || toMiddle - left > left + unit - toMiddle)) {
			digits[digits.length - 1]!--;
			left += unit;
		}
		return { digits, exponent };
	};
	for (let n = String(whole).length - 1; n >= 0; n--) {
		const unit = 10 ** n;
		digits.push(Math.floor(whole / unit));
		whole %= unit;
		const left = (BigInt(whole) << shift) + rest;
		if (left <= delta) {
			exponent += n;
			return round(left, BigInt(unit) << shift);
		}
	}
	do {
		rest *= 10n;
		digits.push(Number(rest >> shift));
		rest &= one - 1n;
		delta *= 10n;
		toMiddle *= 10n;
		exponent--;
	} while (rest > delta);
	return tolerant && -cached.k - exponent >= 9 ? { digits, exponent } : round(rest, one);
}

/** The digits of a number and how many of them stand before the point. */
function digitsOf(size: number, tolerant: boolean): { text: string; point: number } {
	if (size < 1e15 && Number.isInteger(size)) {
		const text = String(size);
		return { text: text.replace(/0+$/, "") || "0", point: text.length };
	}
	const { digits, exponent } = findDigits(size, tolerant);
	return { text: digits.join(""), point: digits.length + exponent };
}

/** Writes numbers with a point if it is within or near the digits. */
function withoutExponent(text: string, point: number, least: number, most: number): string | undefined {
	if (text.length <= point && point <= most) return `${text.padEnd(point, "0")}.0`;
	if (point > 0 && point <= most) return `${text.slice(0, point)}.${text.slice(point)}`;
	return point > least && point <= 0 ? `0.${"0".repeat(-point)}${text}` : undefined;
}

const signOf = (value: number): string => (value < 0 || Object.is(value, -0) ? "-" : "");
const scientific = (text: string): string => (text.length > 1 ? `${text[0]}.${text.slice(1)}` : text);

/** A double as the strict parser writes it: `1.5e+300`. */
export function pointedDouble(value: number): string {
	const { text, point } = digitsOf(Math.abs(value), false);
	const exponent = point - 1;
	const near = withoutExponent(text, point, -4, 15);
	const far = () => `${scientific(text)}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
	return signOf(value) + (near ?? far());
}

/** A double as the tolerant parser writes it: `1.5e300`. */
export function plainDouble(value: number): string {
	const { text, point } = digitsOf(Math.abs(value), true);
	return signOf(value) + (withoutExponent(text, point, -6, 21) ?? `${scientific(text)}e${point - 1}`);
}
