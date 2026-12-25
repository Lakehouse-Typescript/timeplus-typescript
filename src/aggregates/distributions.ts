/** Distributions for statistical tests, with the formulas and the steps in doubles that Boost has. */
import { fail } from "../common/errors.ts";
import { logGamma, ONE, PI, Precise } from "./precise.ts";

/** The logarithm of the beta function. */
const logBeta = (a: Precise, b: Precise): Precise =>
	logGamma(a)
		.plus(logGamma(b))
		.minus(logGamma(a.plus(b)));

/** The part of the beta function up to `x`, which is between 0 and 1, or from there on if `upper`. */
function betaPart(a: number, b: number, x: Precise, upper: boolean): Precise {
	// the fraction converges quickly on one side only
	const isTurned = x.toNumber() > (a + 1) / (a + b + 2);
	const p = Precise.from(isTurned ? b : a);
	const q = Precise.from(isTurned ? a : b);
	const z = isTurned ? ONE.minus(x) : x;
	const sum = p.plus(q);
	const factor = p
		.times(z.log())
		.plus(q.times(ONE.minus(z).log()))
		.minus(logBeta(p, q))
		.exp()
		.over(p);
	let c = ONE;
	let d = ONE.over(ONE.minus(sum.times(z).over(p.plus(1))));
	let fraction = d;
	for (let m = 1; ; m++) {
		const twice = p.plus(2 * m);
		const even = q.minus(m).times(m).times(z).over(twice.minus(1).times(twice));
		d = ONE.over(ONE.plus(even.times(d)));
		c = ONE.plus(even.over(c));
		fraction = fraction.times(d).times(c);
		const odd = p
			.plus(m)
			.times(sum.plus(m))
			.times(z)
			.over(twice.times(twice.plus(1)))
			.negated();
		d = ONE.over(ONE.plus(odd.times(d)));
		c = ONE.plus(odd.over(c));
		const change = d.times(c);
		fraction = fraction.times(change);
		if (change.minus(ONE).size < -90) break;
	}
	const part = factor.times(fraction);
	return upper === isTurned ? part : ONE.minus(part);
}

function beta(a: number, b: number, x: number, upper: boolean): number {
	if (x <= 0 || x >= 1) return x <= 0 === upper ? 1 : 0;
	return betaPart(a, b, Precise.from(x), upper).toNumber();
}

/** 1 - erf(x) */
function complementaryError(x: Precise): Precise {
	const value = x.toNumber();
	if (value < 0) return Precise.from(2).minus(complementaryError(x.negated()));
	if (value > 40) return Precise.from(0);
	const square = x.times(x);
	if (value > 5) {
		// x * exp(-x²) / sqrt(pi) divided by a continued fraction: x² + 1/2 / (1 + 2/2 / (x² + 3/2 / (1 + …
		let fraction = square;
		for (let i = 2 * Math.ceil(2000 / (value * value)) + 40; i > 0; i--) {
			fraction = (i % 2 === 1 ? square : ONE).plus(Precise.from(i).scaled(-1).over(fraction));
		}
		return x.times(square.negated().exp()).over(PI.sqrt()).over(fraction);
	}
	let term = x;
	let sum = x;
	for (let i = 3; term.size > -160; i += 2) {
		term = term.times(square).scaled(1).over(i);
		sum = sum.plus(term);
	}
	return ONE.minus(sum.scaled(1).times(square.negated().exp()).over(PI.sqrt()));
}

/** The factors of the rational functions that Boost has for the error function up to `end`, from the lowest power on. */
const errorFactors = [
	{
		end: 0.5,
		base: 1.044948577880859375,
		above:
			"0.0834305892146531832907 -0.338165134459360935041 -0.0509990735146777432841 -0.00772758345802133288487 -0.000322780120964605683831",
		below: "1.0 0.455004033050794024546 0.0875222600142252549554 0.00858571925074406212772 0.000370900071787748000569",
	},
	{
		end: 1.5,
		base: 0.405935764312744140625,
		above:
			"-0.098090592216281240205 0.178114665841120341155 0.191003695796775433986 0.0888900368967884466578 0.0195049001251218801359 0.00180424538297014223957",
		below:
			"1.0 1.84759070983002217845 1.42628004845511324508 0.578052804889902404909 0.12385097467900864233 0.0113385233577001411017 0.337511472483094676155e-5",
	},
	{
		end: 2.5,
		base: 0.50672817230224609375,
		above:
			"-0.0243500476207698441272 0.0386540375035707201728 0.04394818964209516296 0.0175679436311802092299 0.00323962406290842133584 0.000235839115596880717416",
		below: "1.0 1.53991494948552447182 0.982403709157920235114 0.325732924782444448493 0.0563921837420478160373 0.00410369723978904575884",
	},
	{
		end: 4.5,
		base: 0.5405750274658203125,
		above:
			"0.00295276716530971662634 0.0137384425896355332126 0.00840807615555585383007 0.00212825620914618649141 0.000250269961544794627958 0.113212406648847561139e-4",
		below:
			"1.0 1.04217814166938418171 0.442597659481563127003 0.0958492726301061423444 0.0105982906484876531489 0.000479411269521714493907",
	},
	{
		end: 28,
		base: 0.5579090118408203125,
		above:
			"0.00628057170626964891937 0.0175389834052493308818 -0.212652252872804219852 -0.687717681153649930619 -2.5518551727311523996 -3.22729451764143718517 -2.8175401114513378771",
		below:
			"1.0 2.79257750980575282228 11.0567237927800161565 15.930646027911794143 22.9367376522880577224 13.5064170191802889145 5.48409182238641741584",
	},
].map(({ end, base, above, below }) => ({
	end,
	base,
	above: above.split(" ").map(Precise.parse),
	below: below.split(" ").map(Precise.parse),
}));

const evaluate = (factors: readonly Precise[], x: Precise): Precise => factors.reduceRight((sum, factor) => sum.times(x).plus(factor));

/** 1 - erf(x) with the small errors of Boost, some 1e-17 of the value. */
function boostComplementaryError(value: number): Precise {
	if (value < -0.5) return Precise.from(2).minus(boostComplementaryError(-value));
	const x = Precise.from(value);
	const square = x.times(x);
	const range = errorFactors.findIndex(({ end }) => Math.abs(value) < end);
	if (range < 0) return Precise.from(0);
	const { base, above, below } = errorFactors[range]!;
	const at = range === 0 ? square : range === 4 ? ONE.over(x) : x.minus([0, 0.5, 1.5, 3.5][range]!);
	const factor = evaluate(above, at).over(evaluate(below, at)).plus(base);
	return range === 0 ? ONE.minus(x.times(factor)) : factor.times(square.negated().exp()).over(x);
}

/** The part of the normal distribution below `x`. */
export function normalPart(x: number): number {
	return boostComplementaryError(-(x / Math.SQRT2)).toNumber() / 2;
}

/** The double where {@link complementaryError} is `part`, from 0 to 1. */
function inverseComplementaryError(part: number): number {
	const wanted = Precise.from(part);
	const target = wanted.log();
	// steps of Newton for the logarithm, which is close to a parabola
	let x = Precise.from(Math.sqrt(Math.max(0, -Math.log(part * (2 - part)) * 0.8)));
	for (let i = 0; i < 60; i++) {
		const value = complementaryError(x);
		const slope = x.times(x).negated().exp().scaled(1).over(PI.sqrt()).over(value);
		const step = value.log().minus(target).over(slope);
		x = x.plus(step);
		if (step.sign === 0 || step.size < x.size - 80) break;
	}
	return x.toNumber();
}

/** Above which value the given part of the normal distribution lies. Like Boost, it fails for 0 and 1, where that is infinite. */
export function normalQuantileAbove(part: number): number {
	if (part === 0 || part === 1) {
		fail("STD_EXCEPTION", "Error in function boost::math::erfc_inv<double>(double, double): Overflow Error");
	}
	if (!(part > 0 && part < 1)) return Number.NaN;
	const x = part > 0.5 ? -inverseComplementaryError(2 - 2 * part) : inverseComplementaryError(2 * part);
	return x * Math.SQRT2;
}

/** The part of the t-distribution of Student below `t`. */
export function studentPart(t: number, freedom: number): number {
	if (Number.isNaN(t)) return t;
	if (t === 0) return 0.5;
	if (Math.abs(t) === Number.POSITIVE_INFINITY) return t < 0 ? 0 : 1;
	if (freedom > 1 / Number.EPSILON) return normalPart(t);
	const square = t * t;
	const part =
		freedom > 2 * square
			? beta(0.5, freedom / 2, square / (freedom + square), true) / 2
			: beta(freedom / 2, 0.5, freedom / (freedom + square), false) / 2;
	return t > 0 ? 1 - part : part;
}

/** How much of the t-distribution lies above a value, and how dense it is there. */
function studentAt(x: Precise, freedom: number): { above: Precise; density: Precise } {
	const half = freedom / 2;
	const share = ONE.plus(x.times(x).over(freedom));
	const above =
		share.toNumber() < 1.5 ? betaPart(0.5, half, ONE.minus(ONE.over(share)), true) : betaPart(half, 0.5, ONE.over(share), false);
	const factor = logBeta(Precise.from(half), Precise.from(0.5)).plus(Precise.from(freedom).log().scaled(-1));
	return {
		above: above.scaled(-1),
		density: share
			.log()
			.times(-(half + 0.5))
			.minus(factor)
			.exp(),
	};
}

/** Above which value the given part of the t-distribution lies, for parts below a half. */
export function studentQuantileAbove(part: number, freedom: number): number {
	if (freedom >= 1e20) return normalQuantileAbove(part);
	const target = Precise.from(part);
	if (freedom < 2 || freedom === 2 || freedom === 4) {
		// steps of Newton for the logarithms of both, where the curve bends in one direction only
		let x = Precise.from(Math.max(normalQuantileAbove(part), 1e-300));
		for (;;) {
			const { above, density } = studentAt(x, freedom);
			const step = above.log().minus(target.log()).times(above).over(density.times(x));
			x = x.times(step.exp());
			if (step.sign === 0 || step.size < -80) return x.toNumber();
		}
	}
	// a good guess and one step of Halley; what remains of the error is in the results of Proton
	const x = Precise.from(guessStudentQuantile(part, freedom));
	const { above, density } = studentAt(x, freedom);
	const error = above.minus(target);
	const bend = x.times(freedom + 1).over(x.times(x).plus(freedom));
	return x.plus(error.over(density.minus(error.times(bend).scaled(-1)))).toNumber();
}

function guessStudentQuantile(part: number, freedom: number): number {
	if (freedom === 6 && part >= 1e-150) {
		const a = 4 * (part - part * part);
		const p = 6 * (1 + 0.85498797333834849467655443627193 * (1 / Math.cbrt(a) - 1));
		const next = (2 * (8 * a * p ** 5 - 270 * p * p + 2187)) / (5 * (4 * a * p ** 4 - 216 * p - 243));
		return Math.sqrt(next - 6);
	}
	if (freedom > 0x10000000) return normalQuantileAbove(part);
	if (freedom < 3) {
		const isBody = part > Math.fround(0.2742) - freedom * Math.fround(0.0242143);
		return isBody ? studentBodySeries(part, freedom) : studentTailSeries(part, freedom);
	}
	return part > 2 ** Math.round(freedom / -Math.fround(0.654)) ? hillQuantile(part, freedom) : studentTailSeries(part, freedom);
}

/** G. W. Hill, Algorithm 396, Student's t-Quantiles, with the constants as floats of 32 bits. */
function hillQuantile(part: number, n: number): number {
	const f = Math.fround;
	const a = 1 / (n - 0.5);
	const b = 48 / (a * a);
	let c = (((20700 * a) / b - 98) * a - 16) * a + f(96.36);
	const d = ((94.5 / (b + c) - 3) / b + 1) * Math.sqrt((a * Math.PI) / 2) * n;
	let y = (d * 2 * part) ** (2 / n);
	if (y > f(0.05) + a) {
		const x = -normalQuantileAbove(part);
		y = x * x;
		if (n < 5) c += f(0.3) * (n - 4.5) * (x + f(0.6));
		c += (((f(0.05) * d * x - 5) * x - 7) * x - 2) * x + b;
		y = (((((f(0.4) * y + f(6.3)) * y + 36) * y + 94.5) / c - y - 3) / b + 1) * x;
		y = Math.expm1(a * y * y);
	} else {
		const inner = 1 / (((n + 6) / (n * y) - f(0.089) * d - f(0.822)) * (n + 2) * 3) + 0.5 / (n + 4);
		y = ((inner * y - 1) * (n + 1)) / (n + 2) + 1 / y;
	}
	return Math.sqrt(n * y);
}

/** Γ(n / 2) / Γ(n / 2 + 1 / 2) * sqrt(n * π) */
function gammaRatio(n: number): number {
	const half = Precise.from(n / 2);
	return (
		logGamma(half)
			.minus(logGamma(half.plus(0.5)))
			.exp()
			.toNumber() * Math.sqrt(n * Math.PI)
	);
}

/** W. T. Shaw, Sampling Student's T distribution, section 6. */
function studentTailSeries(part: number, n: number): number {
	const p2 = n + 2;
	const p4 = n + 4;
	const p6 = n + 6;
	const start = -n * (n + 1);
	const factors = [
		1,
		-(n + 1) / (2 * p2),
		(start * (n + 3)) / (8 * p2 ** 2 * p4),
		(start * (n + 5) * ((3 * n + 7) * n - 2)) / (48 * p2 ** 3 * p4 * p6),
		(start * (n + 7) * ((((15 * n + 154) * n + 465) * n + 286) * n * n - 336 * n + 64)) / (384 * p2 ** 4 * p4 ** 2 * p6 * (n + 8)),
		(start * (n + 3) * (n + 9) * polynomial([35, 452, 1573, 600, -2020, 0, 928, -128], n)) /
			(1280 * p2 ** 5 * p4 ** 2 * p6 * (n + 8) * (n + 10)),
		(start *
			(n + 11) *
			polynomial([945, 31506, 425858, 2980236, 11266745, 20675018, 7747124, -22574632, -8565600, 18108416, -7099392, 884736], n)) /
			(46080 * p2 ** 6 * p4 ** 3 * p6 ** 2 * (n + 8) * (n + 10) * (n + 12)),
	];
	const root = Math.sqrt(n);
	const base = (root * gammaRatio(n) * part) ** (1 / n);
	return (polynomial(factors.reverse(), base * base) * root) / base;
}

/** The value of a polynomial, whose factor for the highest power comes first. */
const polynomial = (factors: readonly number[], x: number): number => factors.reduce((sum, factor) => sum * x + factor, 0);

/** The factors of the series below for each odd power of the value, themselves polynomials of 1 / n. */
const bodyFactors: readonly (readonly number[])[] = [
	[1],
	[0.16666666666666666667, 0.16666666666666666667],
	[0.0083333333333333333333, 0.066666666666666666667, 0.058333333333333333333],
	[0.0001984126984126984127, 0.0017857142857142857143, 0.026785714285714285714, 0.025198412698412698413],
	[2.7557319223985890653e-6, 0.00037477954144620811287, -0.0011078042328042328042, 0.010559964726631393298, 0.012039792768959435626],
	[
		2.5052108385441718775e-8, -0.000062705427288760622094, 0.00059458674042007375341, -0.0016095979637646304313, 0.0061039211560044893378,
		0.0038370059724226390893,
	],
	[
		1.6059043836821614599e-10, 0.000015401265401265401265, -0.00016376804137220803887, 0.00069084207973096861986, -0.0012579159844784844785,
		0.0010898206731540064873, 0.0032177478835464946576,
	],
	[
		7.6471637318198164759e-13, -3.9851014346715404916e-6, 0.000049255746366361445727, -0.00024947258047043099953, 0.00064513046951456342991,
		-0.00076245135440323932387, 0.000033530976880017885309, 0.001743826229834000998,
	],
	[
		2.8114572543455207632e-15, 1.0914179173496789432e-6, -0.000015303004486655377567, 0.000090867107935219902229, -0.0002913341446693806735,
		0.00051406605788341121363, -0.00036307660358786885787, -0.00031101086326318780412, 0.00096472747321388644237,
	],
	[
		8.220635246624329717e-18, -3.1239569599829868045e-7, 4.890304529197534621e-6, -0.000033202652391372058698, 0.00012645437628698076975,
		-0.00028690924218514613987, 0.00035764655430568632777, -0.00010230378073700412687, -0.00036942667800009661203,
		0.00054229262813129686486,
	],
];

/** Shaw, equation 56. */
function studentBodySeries(part: number, n: number): number {
	const v = gammaRatio(n) * (0.5 - part);
	return polynomial(bodyFactors.map((factors) => polynomial(factors, 1 / n)).reverse(), v * v) * v;
}

/** The part of the F-distribution of Fisher below `x`. */
export function fisherPart(x: number, freedom1: number, freedom2: number): number {
	const scaled = freedom1 * x;
	return scaled > freedom2
		? beta(freedom2 / 2, freedom1 / 2, freedom2 / (freedom2 + scaled), true)
		: beta(freedom1 / 2, freedom2 / 2, scaled / (freedom2 + scaled), false);
}
