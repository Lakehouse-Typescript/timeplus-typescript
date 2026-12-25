/** Random numbers of well-known distributions. */
import { lgamma } from "../libm/index.ts";
import { randomUnit } from "./source.ts";

/** Gives a random number with each call. */
export type Sampler = () => number;

/** Two independent numbers at a time by the polar method of Marsaglia; the second one is kept for the next call. */
export function normal(mean: number, deviation: number): Sampler {
	let kept = 0;
	let hasKept = false;
	return () => {
		if (hasKept) {
			hasKept = false;
			return kept * deviation + mean;
		}
		let x: number;
		let y: number;
		let square: number;
		do {
			x = 2 * randomUnit() - 1;
			y = 2 * randomUnit() - 1;
			square = x * x + y * y;
		} while (square >= 1 || square === 0);
		const factor = Math.sqrt((-2 * Math.log(square)) / square);
		kept = x * factor;
		hasKept = true;
		return y * factor * deviation + mean;
	};
}

export function exponential(rate: number): Sampler {
	return () => -Math.log(1 - randomUnit()) / rate;
}

/** The gamma distribution by the method of Marsaglia and Tsang. */
export function gamma(shape: number, scale: number): Sampler {
	if (shape === 0) return () => 0;
	if (shape < 0) return belowZero(shape, scale);
	if (shape < 1) {
		const larger = gamma(shape + 1, scale);
		return () => larger() * randomUnit() ** (1 / shape);
	}
	const standard = normal(0, 1);
	const d = shape - 1 / 3;
	const c = 1 / Math.sqrt(9 * d);
	return () => {
		for (;;) {
			const x = standard();
			const v = (1 + c * x) ** 3;
			if (v > 0 && Math.log(randomUnit()) < (x * x) / 2 + d - d * v + d * Math.log(v)) return d * v * scale;
		}
	};
}

/** There is no gamma distribution below zero, but Proton gives numbers there too: above 1 with the density `x ** (shape - 1) * exp(-x)`. */
function belowZero(shape: number, scale: number): Sampler {
	const wait = exponential(1);
	return () => {
		for (;;) {
			const x = shape < -1 ? randomUnit() ** (1 / shape) : 1 + wait();
			if (shape < -1 ? x <= wait() : randomUnit() <= x ** (shape - 1)) return x * scale;
		}
	};
}

const chiSquared = (freedom: number) => gamma(freedom / 2, 2);

function studentT(freedom: number): Sampler {
	const standard = normal(0, 1);
	const squares = chiSquared(freedom);
	return () => standard() * Math.sqrt(freedom / squares());
}

function fisherF(first: number, second: number): Sampler {
	const above = gamma(first / 2, 1);
	const below = gamma(second / 2, 1);
	return () => (second * above()) / (first * below());
}

/** The Poisson distribution: a product of random numbers for small means, else PTRS by Wolfgang Hörmann. */
export function poisson(mean: number): Sampler {
	if (mean === 0) return () => 0;
	if (mean === Number.POSITIVE_INFINITY) return () => mean;
	if (mean < 10) {
		const limit = Math.exp(-mean);
		return () => {
			let count = 0;
			for (let product = randomUnit(); product > limit; product *= randomUnit()) count++;
			return count;
		};
	}
	const deviation = Math.sqrt(mean);
	// So far out nobody can tell the two apart.
	if (mean > 1e9) {
		const near = normal(mean, deviation);
		return () => Math.max(0, Math.round(near()));
	}
	const b = 0.931 + 2.53 * deviation;
	const a = -0.059 + 0.02483 * b;
	const inverse = 1.1239 + 1.1328 / (b - 3.4);
	const quick = 0.9277 - 3.6224 / (b - 2);
	const logMean = Math.log(mean);
	return () => {
		for (;;) {
			const u = randomUnit() - 0.5;
			const v = randomUnit();
			const edge = 0.5 - Math.abs(u);
			const k = Math.floor(((2 * a) / edge + b) * u + mean + 0.43);
			if (edge >= 0.07 && v <= quick) return k;
			if (k < 0 || (edge < 0.013 && v > edge)) continue;
			if (Math.log((v * inverse) / (a / (edge * edge) + b)) <= k * logMean - mean - lgamma(k + 1)) return k;
		}
	};
}

/** What the formula of Stirling leaves out of `log(k!)`. */
const stirlingTail = (k: number) => {
	const next = (k + 1) ** 2;
	return (1 / 12 - (1 / 360 - 1 / 1260 / next) / next) / (k + 1);
};

/** The binomial distribution: jumps from one success to the next if there are few, else BTRS by Wolfgang Hörmann. */
export function binomial(count: number, probability: number): Sampler {
	if (count === 0 || probability === 0) return () => 0;
	if (probability === 1) return () => count;
	if (probability > 0.5) {
		const failures = binomial(count, 1 - probability);
		return () => count - failures();
	}
	const mean = count * probability;
	if (mean < 10) {
		const logFailure = Math.log1p(-probability);
		return () => {
			let successes = 0;
			for (let position = 0; ; successes++) {
				position += Math.floor(Math.log(1 - randomUnit()) / logFailure) + 1;
				if (position > count) return successes;
			}
		};
	}
	const deviation = Math.sqrt(mean * (1 - probability));
	const b = 1.15 + 2.53 * deviation;
	const a = -0.0873 + 0.0248 * b + 0.01 * probability;
	const quick = 0.92 - 4.2 / b;
	const odds = probability / (1 - probability);
	const alpha = (2.83 + 5.1 / b) * deviation;
	const mode = Math.floor((count + 1) * probability);
	const atMode = (mode + 0.5) * Math.log((mode + 1) / (odds * (count - mode + 1))) + stirlingTail(mode) + stirlingTail(count - mode);
	return () => {
		for (;;) {
			const u = randomUnit() - 0.5;
			const v = randomUnit();
			const edge = 0.5 - Math.abs(u);
			const k = Math.floor(((2 * a) / edge + b) * u + mean + 0.5);
			if (k < 0 || k > count) continue;
			if (edge >= 0.07 && v <= quick) return k;
			const limit =
				atMode +
				(count + 1) * Math.log((count - mode + 1) / (count - k + 1)) +
				(k + 0.5) * Math.log((odds * (count - k + 1)) / (k + 1)) -
				stirlingTail(k) -
				stirlingTail(count - k);
			if (Math.log((v * alpha) / (a / (edge * edge) + b)) <= limit) return k;
		}
	};
}

/** Failures before there are `count` successes. */
export function negativeBinomial(count: number, probability: number): Sampler {
	if (count <= 21 * probability) {
		return () => {
			let failures = 0;
			for (let successes = 0; successes < count; ) {
				if (randomUnit() < probability) successes++;
				else failures++;
			}
			return failures;
		};
	}
	const mean = gamma(count, (1 - probability) / probability);
	return () => poisson(mean())();
}

/** How to sample each distribution from its parameters. */
export const samplers = {
	uniform: (least: number, most: number) => () => (most - least) * randomUnit() + least,
	normal,
	log_normal: (mean: number, deviation: number) => {
		const inner = normal(mean, deviation);
		return () => Math.exp(inner());
	},
	exponential,
	chi_squared: chiSquared,
	student_t: studentT,
	fisher_f: fisherF,
	bernoulli: (probability: number) => () => (randomUnit() < probability ? 1 : 0),
	binomial,
	negative_binomial: negativeBinomial,
	// Proton counts these in 32 bits.
	poisson: (mean: number) => {
		const inner = poisson(mean);
		return () => Math.min(inner(), 0x7fffffff);
	},
} as const satisfies Record<string, (first: number, second: number) => Sampler>;
