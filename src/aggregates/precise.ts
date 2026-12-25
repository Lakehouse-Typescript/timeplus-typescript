/**
 * Floats of 160 bits, for functions that have to be exact to the last bit of a double. Proton computes them with 80-bit floats and rounds
 * the result, which nearly always gives the double next to the true value.
 */
const BITS = 160;

const view = new DataView(new ArrayBuffer(8));

/** How many bits a number below 2^1024 has, or one more. */
function bitLength(value: bigint): number {
	view.setFloat64(0, Number(value));
	return value === 0n ? 0 : ((view.getUint16(0) >> 4) & 0x7ff) - 1022;
}

/** `digits * 2 ** power` */
export class Precise {
	readonly digits: bigint;
	readonly power: number;

	private constructor(digits: bigint, power: number) {
		this.digits = digits;
		this.power = power;
	}

	/** Cuts digits off that are too many. */
	static #of(digits: bigint, power: number): Precise {
		const extra = bitLength(digits) - BITS;
		return extra > 0 ? new Precise(digits >> BigInt(extra), power + extra) : new Precise(digits, power);
	}

	static from(value: number | bigint | Precise): Precise {
		if (value instanceof Precise) return value;
		if (typeof value === "bigint") return Precise.#of(value, 0);
		if (Number.isInteger(value) && Math.abs(value) < 2 ** 53) return new Precise(BigInt(value), 0);
		view.setFloat64(0, value);
		const bits = view.getBigUint64(0);
		const exponent = Number((bits >> 52n) & 0x7ffn);
		const digits = (bits & 0xfffffffffffffn) | (exponent > 0 ? 1n << 52n : 0n);
		return new Precise(value < 0 ? -digits : digits, Math.max(exponent, 1) - 1075);
	}

	/** Reads a decimal number with an optional exponent of 10. */
	static parse(this: void, text: string): Precise {
		const [digits, exponent = "0"] = text.split("e") as [string, string?];
		const [whole, fraction = ""] = digits.split(".") as [string, string?];
		return Precise.from(BigInt(whole + fraction)).over(Precise.from(10n ** BigInt(fraction.length - Number(exponent))));
	}

	get sign(): number {
		return this.digits > 0n ? 1 : this.digits < 0n ? -1 : 0;
	}

	/** The power of 2 above the size of the number. */
	get size(): number {
		return this.digits === 0n ? Number.NEGATIVE_INFINITY : bitLength(this.digits) + this.power;
	}

	plus(other: number | Precise): Precise {
		const b = Precise.from(other);
		if (this.digits === 0n) return b;
		if (b.digits === 0n) return this;
		const [high, low] = this.power >= b.power ? [this, b] : [b, this];
		const shift = high.power - low.power;
		if (shift > 2 * BITS) return high;
		return Precise.#of((high.digits << BigInt(shift)) + low.digits, low.power);
	}

	minus(other: number | Precise): Precise {
		return this.plus(Precise.from(other).negated());
	}

	negated(): Precise {
		return new Precise(-this.digits, this.power);
	}

	times(other: number | Precise): Precise {
		const b = Precise.from(other);
		return Precise.#of(this.digits * b.digits, this.power + b.power);
	}

	over(other: number | Precise): Precise {
		const b = Precise.from(other);
		const shift = Math.max(0, BITS + bitLength(b.digits) - bitLength(this.digits));
		return Precise.#of((this.digits << BigInt(shift)) / b.digits, this.power - b.power - shift);
	}

	/** Multiplied by a power of 2. */
	scaled(power: number): Precise {
		return new Precise(this.digits, this.power + power);
	}

	/** The double next to it. */
	toNumber(): number {
		const extra = bitLength(this.digits) - 64;
		if (extra <= 0) return scaledBy(Number(this.digits), this.power);
		// the lowest of 64 bits stands for all that are cut off; below the usual numbers there is room for fewer
		const lost = Math.max(extra, Math.min(extra + 62, -1074 - 2 - this.power));
		const cut = this.digits >> BigInt(lost);
		return scaledBy(Number(cut << BigInt(lost) === this.digits ? cut : cut | 1n), this.power + lost);
	}

	sqrt(): Precise {
		const shift = 2 * BITS - bitLength(this.digits) + 1;
		const even = shift + ((shift + this.power) & 1);
		const square = this.digits << BigInt(Math.max(even, 0));
		let root = 1n << BigInt((bitLength(square) + 1) >> 1);
		for (;;) {
			const next = (root + square / root) >> 1n;
			if (next >= root) break;
			root = next;
		}
		return Precise.#of(root, (this.power - Math.max(even, 0)) / 2);
	}

	exp(): Precise {
		const steps = Math.round(this.toNumber() / Math.LN2);
		const rest = this.minus(LN2.times(steps)).scaled(-10);
		let term = ONE;
		let sum = ONE;
		for (let i = 1; term.size > -BITS; i++) {
			term = term.times(rest).over(i);
			if (term.sign === 0) break;
			sum = sum.plus(term);
		}
		for (let i = 0; i < 10; i++) sum = sum.times(sum);
		return sum.scaled(steps);
	}

	log(): Precise {
		// what is left after the logarithm of the double is so small that few terms are enough
		const { size } = this;
		const near = this.scaled(-size);
		const guess = Precise.from(Math.log(near.toNumber()));
		const power = guess.exp();
		return guess.plus(logByRatio(near.minus(power).over(near.plus(power)))).plus(LN2.times(size));
	}
}

function scaledBy(value: number, power: number): number {
	const half = Math.trunc(power / 2);
	if (power < -1000) return value * 2 ** (power + 1000) * 2 ** -1000;
	return value * 2 ** half * 2 ** (power - half);
}

/** log((1 + x) / (1 - x)) for a small x. */
function logByRatio(x: Precise): Precise {
	const square = x.times(x);
	let power = x;
	let sum = x;
	for (let i = 3; ; i += 2) {
		power = power.times(square);
		if (power.sign === 0 || power.size < x.size - BITS) return sum.scaled(1);
		sum = sum.plus(power.over(i));
	}
}

export const ONE: Precise = Precise.from(1);
const LN2: Precise = logByRatio(ONE.over(3));

/** 16 * atan(1 / 5) - 4 * atan(1 / 239) */
function computePi(): Precise {
	const arctangent = (inverse: number): Precise => {
		let power = ONE.over(inverse);
		let sum = power;
		for (let i = 3; power.size > -BITS - 8; i += 2) {
			power = power.over(-inverse * inverse);
			sum = sum.plus(power.over(i));
		}
		return sum;
	};
	return arctangent(5).times(16).minus(arctangent(239).times(4));
}

export const PI: Precise = computePi();

/** The factors of the series of Stirling, B(2k) / (2k * (2k - 1)). */
function stirlingFactors(count: number): Precise[] {
	// the numbers of Bernoulli by their recurrence, as fractions with a common denominator would be too large
	const numbers: Precise[] = [ONE];
	const factors: Precise[] = [];
	for (let n = 1; n <= 2 * count; n++) {
		let binomial = 1n;
		let sum = Precise.from(0);
		for (let k = 0; k < n; k++) {
			sum = sum.plus(numbers[k]!.times(Precise.from(binomial)));
			binomial = (binomial * BigInt(n + 1 - k)) / BigInt(k + 1);
		}
		const number = n > 1 && n % 2 === 1 ? Precise.from(0) : sum.over(-(n + 1));
		numbers.push(number);
		if (n % 2 === 0) factors.push(number.over(n * (n - 1)));
	}
	return factors;
}

let stirling: Precise[] | undefined;

/** The logarithm of the gamma function of a positive number. */
export function logGamma(x: Precise): Precise {
	stirling ??= stirlingFactors(24);
	let z = x;
	let product = ONE;
	while (z.toNumber() < 24) {
		product = product.times(z);
		z = z.plus(1);
	}
	const square = z.times(z);
	let power = z;
	let sum = z.minus(0.5).times(z.log()).minus(z).plus(PI.scaled(1).log().scaled(-1));
	for (const factor of stirling) {
		const term = factor.over(power);
		if (term.size < -BITS) break;
		sum = sum.plus(term);
		power = power.times(square);
	}
	return sum.minus(product.log());
}
