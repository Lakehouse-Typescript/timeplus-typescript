/** Variance, skewness, kurtosis, covariance and correlation. */
import type { Column, ColumnBuilder } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import { pow } from "../common/pow.ts";
import { floatToWide } from "../functions/core/extended.ts";
import { type DataType, isDecimal, types } from "../types/index.ts";
import type { AggregateFunction } from "./aggregate-function.ts";
import { decimalScale, decimalToNumber, floatReader, numericWidth } from "./numbers.ts";
import { type Rows, SlotsFunction } from "./slots.ts";
import {
	BoundAggregate,
	type Call,
	defineAggregate,
	illegalType,
	noParameters,
	oneArgument,
	type RowStep,
	twoArguments,
} from "./support.ts";
import { readNumber, writeNumber } from "./value-list.ts";

type Round = (value: number) => number;
const exact: Round = (value) => value;

/** Zero in place of what is negative or no number. */
const atLeastZero = (value: number): number => (value > 0 ? value : 0);

/** The spread of values from their count, their sum and the sum of their squares. */
function populationVariance(m: Float64Array, round: Round): number {
	if (m[0] === 0) return Number.NaN;
	return atLeastZero(round(round(m[2]! - round(round(m[1]! * m[1]!) / m[0]!)) / m[0]!));
}

function sampleVariance(m: Float64Array, round: Round): number {
	if (m[0]! <= 1) return Number.NaN;
	return atLeastZero(round(round(m[2]! - round(round(m[1]! * m[1]!) / m[0]!)) / round(m[0]! - 1)));
}

function thirdMoment(m: Float64Array, round: Round): number {
	const [n, sum, squares, cubes] = m as unknown as [number, number, number, number];
	if (n === 1) return 0;
	const inner = round(round(3 * squares) - round(round(round(2 * sum) * sum) / n));
	return round(round(cubes - round(round(inner * sum) / n)) / n);
}

function fourthMoment(m: Float64Array, round: Round): number {
	const [n, sum, squares, cubes, fourths] = m as unknown as [number, number, number, number, number];
	if (n === 1) return 0;
	const innermost = round(round(6 * squares) - round(round(round(3 * sum) * sum) / n));
	const inner = round(round(4 * cubes) - round(round(innermost * sum) / n));
	return round(round(fourths - round(round(inner * sum) / n)) / n);
}

/** What the functions of one argument give: `var`, `stddev`, `skew` or `kurt`, of all values or of a sample of them. */
interface Kind {
	readonly degree: 2 | 3 | 4;
	readonly isSample: boolean;
	readonly hasRoot?: boolean;
}

const kinds: Record<string, Kind> = {
	var_pop: { degree: 2, isSample: false },
	var_samp: { degree: 2, isSample: true },
	stddev_pop: { degree: 2, isSample: false, hasRoot: true },
	stddev_samp: { degree: 2, isSample: true, hasRoot: true },
	skew_pop: { degree: 3, isSample: false },
	skew_samp: { degree: 3, isSample: true },
	kurt_pop: { degree: 4, isSample: false },
	kurt_samp: { degree: 4, isSample: true },
};

/** The result of a kind from the variance and from the moment of a higher degree. */
function finish({ degree, hasRoot }: Kind, variance: number, moment: () => number): number {
	if (degree === 2) return hasRoot ? Math.sqrt(variance) : variance;
	return variance > 0 ? moment() / pow(variance, degree === 3 ? 1.5 : 2) : Number.NaN;
}

/** States of floats of 32 bits, if all arguments are such. */
abstract class SumsFunction extends SlotsFunction {
	readonly isSingle: boolean;
	readonly resultType: DataType;
	protected readonly round: Round;

	constructor(name: string, argumentTypes: readonly DataType[]) {
		super(name, argumentTypes);
		this.isSingle = argumentTypes.every((type) => type.id === "float32");
		this.resultType = this.isSingle ? types.float32 : types.float64;
		this.round = this.isSingle ? Math.fround : exact;
	}

	override merge(state: Float64Array, other: Float64Array): void {
		super.merge(state, other);
		if (this.isSingle) for (let i = 0; i < this.width; i++) state[i] = Math.fround(state[i]!);
	}

	override serialize(state: Float64Array, output: ByteWriter): void {
		if (this.isSingle) for (let i = 0; i < this.width; i++) output.f32(state[i]!);
		else super.serialize(state, output);
	}

	override deserialize(input: ByteReader): Float64Array {
		if (!this.isSingle) return super.deserialize(input);
		return this.create().map(() => input.f32());
	}
}

/** `var_pop`, `stddev_samp`, `skew_pop`, `kurt_samp` and so on from sums of powers. */
class MomentsFunction extends SumsFunction {
	readonly width: number;
	readonly #kind: Kind;

	constructor(name: string, argumentTypes: readonly DataType[]) {
		super(name, argumentTypes);
		this.#kind = kinds[name]!;
		this.width = this.#kind.degree + 1;
	}

	addRows(slots: Float64Array, args: readonly Column[], { start, end, groups, group, mask }: Rows): void {
		const values = this.floats(args, 0);
		const { width, round } = this;
		const { degree } = this.#kind;
		if (this.isSingle) {
			for (let row = start; row < end; row++) {
				if (mask && mask[row - start] === 0) continue;
				const at = width * (groups ? groups[row]! : group);
				let power = values[row]!;
				slots[at] = Math.fround(slots[at]! + 1);
				slots[at + 1] = Math.fround(slots[at + 1]! + power);
				for (let i = 2; i <= degree; i++) {
					power = Math.fround(power * values[row]!);
					slots[at + i] = round(slots[at + i]! + power);
				}
			}
			return;
		}
		for (let row = start; row < end; row++) {
			if (mask && mask[row - start] === 0) continue;
			const at = width * (groups ? groups[row]! : group);
			const value = values[row]!;
			const square = value * value;
			slots[at]!++;
			slots[at + 1]! += value;
			slots[at + 2]! += square;
			if (degree > 2) {
				slots[at + 3]! += square * value;
				if (degree > 3) slots[at + 4]! += square * value * value;
			}
		}
	}

	result(state: Float64Array, output: ColumnBuilder): void {
		const { round } = this;
		const variance = this.#kind.isSample ? sampleVariance(state, round) : populationVariance(state, round);
		output.append(finish(this.#kind, variance, () => (this.width === 4 ? thirdMoment(state, round) : fourthMoment(state, round))));
	}
}

const wrap = (value: bigint): bigint => BigInt.asIntN(128, value);

function overflow(name: "the" | "The"): never {
	return fail("DECIMAL_OVERFLOW", `${name} decimal math overflow`);
}

/** The difference, which has to fit into 128 bits. Products wrap around, as in Proton. */
function difference(a: bigint, b: bigint): bigint {
	const result = a - b;
	if (wrap(result) !== result) overflow("The");
	return result;
}

interface DecimalState {
	count: bigint;
	/** Sums of the values, of their squares and so on. */
	readonly sums: bigint[];
}

/** The same for decimals, with sums as integers of 128 bits. */
class DecimalMomentsFunction extends BoundAggregate<DecimalState> {
	readonly resultType = types.float64;
	readonly #kind: Kind;
	readonly #scale: number;

	constructor(name: string, argumentTypes: readonly DataType[]) {
		super(name, argumentTypes);
		this.#kind = kinds[name]!;
		this.#scale = decimalScale(argumentTypes[0]!);
	}

	create(): DecimalState {
		return { count: 0n, sums: new Array(this.#kind.degree).fill(0n) };
	}

	bind(args: readonly Column[]): RowStep<DecimalState> {
		// the values take a way through floats in Proton
		const read = floatReader(this.argumentTypes[0]!, args[0]!);
		return (state, row) => {
			const value = wrap(floatToWide(read(row), false));
			state.count++;
			state.sums[0] = wrap(state.sums[0]! + value);
			let power = value;
			for (let i = 1; i < state.sums.length; i++) {
				power = wrap(power * value);
				const sum = state.sums[i]! + power;
				state.sums[i] = wrap(sum);
				if (state.sums[i] !== sum) overflow("the");
			}
		};
	}

	merge(state: DecimalState, other: DecimalState): void {
		state.count += other.count;
		state.sums.forEach((own, i) => {
			const sum = own + other.sums[i]!;
			state.sums[i] = wrap(sum);
			if (i > 0 && state.sums[i] !== sum) overflow("The");
		});
	}

	/** A sum of powers of `degree` as a float, divided by a count. */
	#mean(sum: bigint, count: bigint, degree: number): number {
		return decimalToNumber(wrap(sum / count), this.#scale * degree);
	}

	#variance({ count, sums }: DecimalState): number {
		const { isSample } = this.#kind;
		if (count === 0n) return isSample ? Number.NaN : Number.POSITIVE_INFINITY;
		if (count === 1n && isSample) return Number.POSITIVE_INFINITY;
		const [sum, squares] = sums as [bigint, bigint];
		return atLeastZero(this.#mean(difference(squares, wrap(sum * sum) / count), isSample ? count - 1n : count, 2));
	}

	#moment({ count, sums }: DecimalState): number {
		if (count === 0n) return Number.POSITIVE_INFINITY;
		const [sum, squares, cubes, fourths] = sums as [bigint, bigint, bigint, bigint];
		const less = (part: bigint, inner: bigint) => difference(part, wrap(inner * sum) / count);
		if (sums.length === 3) return this.#mean(less(cubes, less(wrap(3n * squares), wrap(2n * sum))), count, 3);
		return this.#mean(less(fourths, less(wrap(4n * cubes), less(wrap(6n * squares), wrap(3n * sum)))), count, 4);
	}

	result(state: DecimalState, output: ColumnBuilder): void {
		output.append(finish(this.#kind, this.#variance(state), () => this.#moment(state)));
	}

	serialize({ count, sums }: DecimalState, output: ByteWriter): void {
		output.u64(count);
		for (const sum of sums) writeNumber("i128", sum, output);
	}

	deserialize(input: ByteReader): DecimalState {
		return { count: input.u64(), sums: this.create().sums.map(() => readNumber("i128", input) as bigint) };
	}

	override clone({ count, sums }: DecimalState): DecimalState {
		return { count, sums: sums.slice() };
	}
}

/** `covar_pop`, `covar_samp` and `corr`: the count, the sums of x, y and x * y, and for `corr` also of x * x and y * y. */
class PairMomentsFunction extends SumsFunction {
	readonly width: number;

	constructor(name: string, argumentTypes: readonly DataType[]) {
		super(name, argumentTypes);
		this.width = name === "corr" ? 6 : 4;
	}

	addRows(slots: Float64Array, args: readonly Column[], { start, end, groups, group, mask }: Rows): void {
		const xs = this.floats(args, 0);
		const ys = this.floats(args, 1);
		const { width, isSingle } = this;
		for (let row = start; row < end; row++) {
			if (mask && mask[row - start] === 0) continue;
			const at = width * (groups ? groups[row]! : group);
			const x = xs[row]!;
			const y = ys[row]!;
			if (isSingle) {
				slots[at] = Math.fround(slots[at]! + 1);
				slots[at + 1] = Math.fround(slots[at + 1]! + x);
				slots[at + 2] = Math.fround(slots[at + 2]! + y);
				slots[at + 3] = Math.fround(slots[at + 3]! + Math.fround(x * y));
				if (width === 4) continue;
				slots[at + 4] = Math.fround(slots[at + 4]! + Math.fround(x * x));
				slots[at + 5] = Math.fround(slots[at + 5]! + Math.fround(y * y));
				continue;
			}
			slots[at]!++;
			slots[at + 1]! += x;
			slots[at + 2]! += y;
			slots[at + 3]! += x * y;
			if (width === 4) continue;
			slots[at + 4]! += x * x;
			slots[at + 5]! += y * y;
		}
	}

	result(state: Float64Array, output: ColumnBuilder): void {
		const { round } = this;
		const [n, x, y, xy, x2, y2] = state as unknown as [number, number, number, number, number, number];
		if (this.width === 4) {
			const sum = round(xy - round(round(x * y) / n));
			output.append(this.name === "covar_pop" ? sum / n : n === 0 ? Number.NaN : sum / round(n - 1));
			return;
		}
		const spread = (sum: number, squares: number) => round(round(n * squares) - round(sum * sum));
		output.append(round(round(n * xy) - round(x * y)) / round(Math.sqrt(round(spread(x, x2) * spread(y, y2)))));
	}
}

/** Whether two counts are large and close to each other, so that the mean of both needs another formula. */
function areComparable(a: number, b: number): boolean {
	const least = Math.min(a, b);
	return least > 10000 && 1 - least / Math.max(a, b) < 0.001;
}

function mergedMean(mean: number, count: number, other: number, otherCount: number): number {
	const total = count + otherCount;
	return areComparable(count, otherCount) ? (otherCount * other + count * mean) / total : other + (mean - other) * (count / total);
}

/** Functions that keep means and not sums, which is more exact. The first slot has the count. */
abstract class StableFunction extends SlotsFunction {
	readonly resultType = types.float64;

	override serialize(state: Float64Array, output: ByteWriter): void {
		output.varUInt(state[0]!);
		for (let i = 1; i < this.width; i++) output.f64(state[i]!);
	}

	override deserialize(input: ByteReader): Float64Array {
		const state = this.create();
		state[0] = input.varUInt();
		for (let i = 1; i < this.width; i++) state[i] = input.f64();
		return state;
	}

	/** The sum of products divided by the count or by one less. */
	protected mean(sum: number, count: number): number {
		if (this.name.includes("_samp")) return count < 2 ? Number.POSITIVE_INFINITY : sum / (count - 1);
		return count === 0 ? Number.POSITIVE_INFINITY : count === 1 ? 0 : sum / count;
	}
}

/** `var_pop_stable`, `stddev_samp_stable` and so on: the count, the mean and the sum of squares of the distances from it. */
class StableVarianceFunction extends StableFunction {
	readonly width = 3;

	addRows(slots: Float64Array, args: readonly Column[], { start, end, groups, group, mask }: Rows): void {
		const values = this.floats(args, 0);
		for (let row = start; row < end; row++) {
			if (mask && mask[row - start] === 0) continue;
			const at = 3 * (groups ? groups[row]! : group);
			const value = values[row]!;
			const mean = slots[at + 1]!;
			const distance = value - mean;
			const next = mean + distance / ++slots[at]!;
			slots[at + 1] = next;
			slots[at + 2]! += distance * (value - next);
		}
	}

	override merge(state: Float64Array, other: Float64Array): void {
		const [count, mean, squares] = state as unknown as [number, number, number];
		const [otherCount, otherMean, otherSquares] = other as unknown as [number, number, number];
		const total = count + otherCount;
		if (total === 0) return;
		const distance = mean - otherMean;
		state[0] = total;
		state[1] = mergedMean(mean, count, otherMean, otherCount);
		state[2] = squares + (otherSquares + distance * distance * ((count * otherCount) / total));
	}

	result(state: Float64Array, output: ColumnBuilder): void {
		const variance = this.mean(state[2]!, state[0]!);
		output.append(this.name.startsWith("stddev") ? Math.sqrt(variance) : variance);
	}
}

/** `covar_pop_stable`, `covar_samp_stable` and `corr_stable`: the count, both means, the sum of products, and for `corr_stable` of squares. */
class StablePairFunction extends StableFunction {
	readonly width: number;

	constructor(name: string, argumentTypes: readonly DataType[]) {
		super(name, argumentTypes);
		this.width = name === "corr_stable" ? 6 : 4;
	}

	addRows(slots: Float64Array, args: readonly Column[], { start, end, groups, group, mask }: Rows): void {
		const xs = this.floats(args, 0);
		const ys = this.floats(args, 1);
		const { width } = this;
		for (let row = start; row < end; row++) {
			if (mask && mask[row - start] === 0) continue;
			const at = width * (groups ? groups[row]! : group);
			const x = xs[row]!;
			const y = ys[row]!;
			const xDistance = x - slots[at + 1]!;
			const yBefore = slots[at + 2]!;
			const yDistance = y - yBefore;
			const count = ++slots[at]!;
			const xMean = slots[at + 1]! + xDistance / count;
			const yMean = yBefore + yDistance / count;
			slots[at + 1] = xMean;
			slots[at + 2] = yMean;
			slots[at + 3]! += (x - xMean) * (y - yBefore);
			if (width === 4) continue;
			slots[at + 4]! += xDistance * (x - xMean);
			slots[at + 5]! += yDistance * (y - yMean);
		}
	}

	override merge(state: Float64Array, other: Float64Array): void {
		const count = state[0]!;
		const otherCount = other[0]!;
		const total = count + otherCount;
		if (total === 0) return;
		const factor = (count * otherCount) / total;
		const xDistance = state[1]! - other[1]!;
		const yDistance = state[2]! - other[2]!;
		state[0] = total;
		state[1] = mergedMean(state[1]!, count, other[1]!, otherCount);
		state[2] = mergedMean(state[2]!, count, other[2]!, otherCount);
		state[3]! += other[3]! + xDistance * yDistance * factor;
		if (this.width === 4) return;
		state[4] = state[4]! + other[4]! + xDistance * xDistance * factor;
		state[5] = state[5]! + other[5]! + yDistance * yDistance * factor;
	}

	result(state: Float64Array, output: ColumnBuilder): void {
		if (this.width === 4) output.append(this.mean(state[3]!, state[0]!));
		else output.append(state[0]! < 2 ? Number.POSITIVE_INFINITY : state[3]! / Math.sqrt(state[4]! * state[5]!));
	}
}

type Make = (name: string, argumentTypes: readonly DataType[]) => AggregateFunction;

function one(make: Make, makeForDecimals?: Make): (call: Call) => AggregateFunction {
	return (call) => {
		noParameters(call);
		const type = oneArgument(call);
		if (makeForDecimals && isDecimal(type)) return makeForDecimals(call.name, call.types);
		if (numericWidth(type) === 0) illegalType(`Illegal type ${type.name} of argument for aggregate function ${call.name}`);
		return make(call.name, call.types);
	};
}

/** Whether a type is one of plain numbers with up to 64 bits. */
export function isBasicNumber(type: DataType): boolean {
	return !type.id.startsWith("enum") && numericWidth(type) > 0 && numericWidth(type) <= 8;
}

function two(make: Make): (call: Call) => AggregateFunction {
	return (call) => {
		noParameters(call);
		const [first, second] = twoArguments(call);
		if (!isBasicNumber(first) || !isBasicNumber(second)) {
			illegalType(`Illegal types ${first.name} and ${second.name} of arguments for aggregate function ${call.name}`);
		}
		return make(call.name, call.types);
	};
}

export function registerMoments(): void {
	const simple = one(
		(name, argumentTypes) => new MomentsFunction(name, argumentTypes),
		(name, argumentTypes) => new DecimalMomentsFunction(name, argumentTypes),
	);
	for (const name of Object.keys(kinds)) defineAggregate(name, simple);
	const pairs = two((name, argumentTypes) => new PairMomentsFunction(name, argumentTypes));
	for (const name of ["covar_pop", "covar_samp", "corr"]) defineAggregate(name, pairs);
	const stable = one((name, argumentTypes) => new StableVarianceFunction(name, argumentTypes));
	for (const name of ["var_pop_stable", "var_samp_stable", "stddev_pop_stable", "stddev_samp_stable"]) defineAggregate(name, stable);
	const stablePairs = two((name, argumentTypes) => new StablePairFunction(name, argumentTypes));
	for (const name of ["covar_pop_stable", "covar_samp_stable", "corr_stable"]) defineAggregate(name, stablePairs);
}
