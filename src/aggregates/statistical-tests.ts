/** Tests for whether samples differ: of Student and Welch, by z-scores, by variance and by ranks; and the correlation of ranks. */
import type { Column, ColumnBuilder, TupleBuilder, Value } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError, fail } from "../common/errors.ts";
import { pow } from "../common/pow.ts";
import { type DataType, isDecimal, TupleType, types } from "../types/index.ts";
import { fisherPart, normalPart, normalQuantileAbove, studentPart, studentQuantileAbove } from "./distributions.ts";
import { scaledReader, numericWidth } from "./numbers.ts";
import { unsignedWords } from "./quantile-base.ts";
import { type Rows, SlotsFunction } from "./slots.ts";
import {
	BoundAggregate,
	type Call,
	defineAggregate,
	getFloat,
	grown,
	isIntegerParameter,
	noParameters,
	type RowStep,
	twoArguments,
	wrongCount,
} from "./support.ts";
import { NumberList } from "./value-list.ts";

/** A tuple of floats with names. */
function floatsType(names: string): TupleType {
	const list = names.split(" ");
	return new TupleType(
		list.map(() => types.float64),
		list,
	);
}

function appendFloats(output: ColumnBuilder, values: readonly number[]): void {
	const tuple = output as TupleBuilder;
	values.forEach((value, i) => {
		tuple.elements[i]!.append(value);
	});
	tuple.commit();
}

/** `std::min(1.0, std::max(0.0, value))` */
const probability = (value: number): number => (value > 0 ? Math.min(value, 1) : 0);

/** Whether a type counts as a number: decimals do, enums and dates do not. */
export function isNumber(type: DataType): boolean {
	return isDecimal(type) || (numericWidth(type) > 0 && !type.id.startsWith("enum"));
}

/** For each row, whether it belongs to the second sample: the lowest byte of the second argument is not zero. */
class SecondSample {
	#column: Column | undefined;
	#words: Int32Array = new Int32Array(0);

	of(type: DataType, column: Column): Int32Array {
		if (this.#column !== column) {
			this.#words = unsignedWords(type, column);
			this.#column = column;
		}
		return this.#words;
	}
}

/** The count and the sum of each sample, and for `student_ttest` and `welch_ttest` also the sum of squares: nx, ny, x1, y1, x2, y2. */
abstract class SampleMeansFunction extends SlotsFunction {
	readonly #second = new SecondSample();

	addRows(slots: Float64Array, args: readonly Column[], { start, end, groups, group, mask }: Rows): void {
		const values = this.floats(args, 0);
		const second = this.#second.of(this.argumentTypes[1]!, args[1]!);
		const { width } = this;
		for (let row = start; row < end; row++) {
			if (mask && mask[row - start] === 0) continue;
			const value = values[row]!;
			const at = width * (groups ? groups[row]! : group) + ((second[2 * row]! & 0xff) !== 0 ? 1 : 0);
			slots[at]!++;
			slots[at + 2]! += value;
			if (width === 6) slots[at + 4]! += value * value;
		}
	}
}

type TestState = readonly [nx: number, ny: number, x1: number, y1: number, x2: number, y2: number];

/** The sum of the squares of the distances from the mean. */
const squaresAround = (mean: number, count: number, sum: number, squares: number): number => squares + count * mean * mean - 2 * mean * sum;

/** `student_ttest` and `welch_ttest`, with an interval for the difference of the means if there is a parameter. */
class TTestFunction extends SampleMeansFunction {
	readonly width = 6;
	readonly resultType: DataType;
	readonly #confidence: number | undefined;

	constructor(name: string, argumentTypes: readonly DataType[], parameters: readonly Value[]) {
		super(name, argumentTypes, parameters);
		this.resultType = floatsType(`t_statistic p_value${parameters.length > 0 ? " confidence_interval_low confidence_interval_high" : ""}`);
		if (parameters.length === 0) return;
		const level = getFloat(parameters[0]!);
		if (!Number.isFinite(level)) fail("BAD_ARGUMENTS", `Aggregate function ${name} requires finite parameter values.`);
		if (level < Number.EPSILON || level >= 1 || Math.abs(level - 1) < Number.EPSILON) {
			fail("BAD_ARGUMENTS", `Confidence level parameter must be between 0 and 1 in aggregate function ${name}.`);
		}
		this.#confidence = level;
	}

	result(state: Float64Array, output: ColumnBuilder): void {
		const [nx, ny, x1, y1, x2, y2] = state as unknown as TestState;
		const isStudent = this.name === "student_ttest";
		const xMean = x1 / nx;
		const yMean = y1 / ny;
		const xSquares = squaresAround(xMean, nx, x1, x2);
		const ySquares = squaresAround(yMean, ny, y1, y2);
		const error = Math.sqrt(xSquares / (nx - 1) / nx + ySquares / (ny - 1) / ny);
		const isEnough = isStudent ? nx > 0 && ny > 0 && nx + ny > 2 : nx > 1 && ny > 1;
		if (!isEnough || error < 10 * Number.EPSILON * Math.max(Math.abs(xMean), Math.abs(yMean))) {
			appendFloats(output, new Array(this.#confidence === undefined ? 2 : 4).fill(Number.NaN));
			return;
		}
		const freedom = isStudent ? nx + ny - 2 : welchFreedom(nx, ny, xSquares / (nx - 1), ySquares / (ny - 1));
		const statistic = (xMean - yMean) / (isStudent ? Math.sqrt(((xSquares + ySquares) / freedom) * (1 / nx + 1 / ny)) : error);
		if (isStudent && Number.isNaN(statistic)) fail("BAD_ARGUMENTS", "Resulted t-statistics is NaN");
		const results = [statistic, probability(2 * studentPart(-Math.abs(statistic), freedom))];
		if (this.#confidence !== undefined) {
			const distance = studentQuantileAbove((1 - this.#confidence) / 2, freedom) * error;
			results.push(xMean - yMean - distance, xMean - yMean + distance);
		}
		appendFloats(output, results);
	}
}

function welchFreedom(nx: number, ny: number, xVariance: number, yVariance: number): number {
	const root = xVariance / nx + yVariance / ny;
	const x = (xVariance * xVariance) / (nx * nx * (nx - 1));
	const y = (yVariance * yVariance) / (ny * ny * (ny - 1));
	const freedom = (root * root) / (x + y);
	if (freedom > 0 && freedom < Number.POSITIVE_INFINITY) return freedom;
	// a nan that comes from the values has no sign, one that comes from calculating with infinite ones has
	const text = Number.isNaN(freedom) && !Number.isNaN(root) ? "-nan" : String(freedom).toLowerCase().replace("infinity", "inf");
	return fail(
		"BAD_ARGUMENTS",
		`Cannot calculate p_value, because the t-distribution                 has inappropriate value of degrees of freedom (=${text}). It should be > 0`,
	);
}

/** `mean_ztest(variance of x, variance of y, confidence)` */
class MeanZTestFunction extends SampleMeansFunction {
	readonly width = 4;
	readonly resultType: DataType = floatsType("z_statistic p_value confidence_interval_low confidence_interval_high");
	readonly #xVariance: number;
	readonly #yVariance: number;
	readonly #confidence: number;

	constructor(name: string, argumentTypes: readonly DataType[], parameters: readonly Value[]) {
		super(name, argumentTypes, parameters);
		const [x, y, confidence] = parameters.map(getFloat) as [number, number, number];
		if (![x, y, confidence].every(Number.isFinite)) fail("BAD_ARGUMENTS", `Aggregate function ${name} requires finite parameter values.`);
		if (x < 0 || y < 0) {
			fail("BAD_ARGUMENTS", `Population variance parameters must be larger than or equal to zero in aggregate function ${name}.`);
		}
		if (confidence <= 0 || confidence >= 1) {
			fail("BAD_ARGUMENTS", `Confidence level parameter must be between 0 and 1 in aggregate function ${name}.`);
		}
		this.#xVariance = x;
		this.#yVariance = y;
		this.#confidence = confidence;
	}

	result(state: Float64Array, output: ColumnBuilder): void {
		const [nx, ny, x1, y1] = state as unknown as TestState;
		const difference = x1 / nx - y1 / ny;
		const error = Math.sqrt(this.#xVariance / nx + this.#yVariance / ny);
		const score = difference / error;
		const isKnown = Number.isFinite(score);
		const distance = normalQuantileAbove((1 - this.#confidence) / 2) * error;
		appendFloats(output, [
			isKnown ? score : Number.NaN,
			isKnown ? probability(2 * normalPart(-Math.abs(score))) : 0,
			difference - distance,
			difference + distance,
		]);
	}
}

interface VarianceState {
	/** Sums of the values of each group, sums of their squares, and their counts. */
	sums: Float64Array;
	squares: Float64Array;
	counts: Float64Array;
	size: number;
}

/** `analysis_of_variance(value, number of the group)` */
class AnalysisOfVarianceFunction extends BoundAggregate<VarianceState> {
	readonly resultType: DataType = floatsType("f_statistic p_value");

	create(): VarianceState {
		return { sums: new Float64Array(2), squares: new Float64Array(2), counts: new Float64Array(2), size: 0 };
	}

	bind(args: readonly Column[]): RowStep<VarianceState> {
		const value = scaledReader(this.argumentTypes[0]!, args[0]!);
		const groups = unsignedWords(this.argumentTypes[1]!, args[1]!);
		return (state, row) => {
			const group = groups[2 * row]! >>> 0;
			const top = groups[2 * row + 1]! >>> 0;
			if (top !== 0 || group >= MOST_GROUPS) tooManyGroups((BigInt(top) << 32n) + BigInt(group) + 1n);
			reserveGroups(state, group + 1);
			const number = value(row);
			state.sums[group]! += number;
			state.squares[group]! += number * number;
			state.counts[group]!++;
		};
	}

	merge(state: VarianceState, other: VarianceState): void {
		reserveGroups(state, other.size);
		for (let i = 0; i < other.size; i++) {
			state.sums[i]! += other.sums[i]!;
			state.squares[i]! += other.squares[i]!;
			state.counts[i]! += other.counts[i]!;
		}
	}

	result({ sums, squares, counts, size }: VarianceState, output: ColumnBuilder): void {
		let count = 0;
		for (let i = 0; i < size; i++) count += counts[i]!;
		if (size === 1) fail("BAD_ARGUMENTS", "There should be more than one group to calculate f-statistics");
		if (size === count) fail("BAD_ARGUMENTS", "There is only one observation in each group");
		let sum = 0;
		for (let i = 0; i < size; i++) sum += sums[i]!;
		const mean = sum / count;
		let between = 0;
		let within = 0;
		for (let i = 0; i < size; i++) {
			const n = counts[i]!;
			if (n === 0) fail("BAD_ARGUMENTS", `There is no observations for group ${i}`);
			const own = sums[i]! / n;
			between += n * (own - mean) * (own - mean);
			within += squares[i]! + n * own * own - 2 * own * sums[i]!;
		}
		const statistic = (between * (count - size)) / (within * (size - 1));
		if (!(statistic >= 0 && statistic < Number.POSITIVE_INFINITY)) {
			fail("BAD_ARGUMENTS", "F statistic is not defined or infinite for these arguments");
		}
		appendFloats(output, [statistic, probability(1 - fisherPart(statistic, size - 1, count - size))]);
	}

	serialize({ sums, squares, counts, size }: VarianceState, output: ByteWriter): void {
		for (const list of [sums, squares]) {
			output.varUInt(size);
			for (let i = 0; i < size; i++) output.f64(list[i]!);
		}
		output.varUInt(size);
		for (let i = 0; i < size; i++) output.u64(BigInt(counts[i]!));
	}

	deserialize(input: ByteReader): VarianceState {
		const floats = (read: () => number): Float64Array => {
			const size = input.varUInt();
			input.need(size * 8);
			return new Float64Array(size).map(read);
		};
		const sums = floats(() => input.f64());
		const squares = floats(() => input.f64());
		const counts = floats(() => Number(input.u64()));
		return { sums, squares: grown(squares, sums.length), counts: grown(counts, sums.length), size: sums.length };
	}
}

const MOST_GROUPS = 1048576;

function tooManyGroups(count: bigint | number): never {
	return fail("BAD_ARGUMENTS", `Too many groups for analysis of variance (should be no more than ${MOST_GROUPS}, got ${count})`);
}

function reserveGroups(state: VarianceState, size: number): void {
	if (state.size >= size) return;
	if (size > MOST_GROUPS) tooManyGroups(size);
	state.sums = grown(state.sums, size);
	state.squares = grown(state.squares, size);
	state.counts = grown(state.counts, size);
	state.size = size;
}

/** Two samples, without any nan. */
export interface Samples {
	readonly x: NumberList;
	readonly y: NumberList;
}

export abstract class SamplesFunction extends BoundAggregate<Samples> {
	create(): Samples {
		return { x: new NumberList("f64"), y: new NumberList("f64") };
	}

	merge(state: Samples, other: Samples): void {
		state.x.pushAll(other.x);
		state.y.pushAll(other.y);
	}

	serialize({ x, y }: Samples, output: ByteWriter): void {
		output.varUInt(x.size);
		output.varUInt(y.size);
		x.write(output);
		y.write(output);
	}

	deserialize(input: ByteReader): Samples {
		const xSize = input.varUInt();
		const ySize = input.varUInt();
		return { x: new NumberList("f64").read(input, xSize), y: new NumberList("f64").read(input, ySize) };
	}

	override clone({ x, y }: Samples): Samples {
		return { x: x.clone(), y: y.clone() };
	}
}

function pushNumber(list: NumberList, value: number): void {
	if (!Number.isNaN(value)) list.push(value);
}

/** The ranks of values, where equal ones share the mean of their ranks, and a factor that corrects for such ties. */
function ranksOf(values: Float64Array): { ranks: Float64Array; correction: number } {
	const { length } = values;
	const order = new Uint32Array(length).map((_, i) => i).sort((a, b) => values[a]! - values[b]! || 0);
	const ranks = new Float64Array(length);
	let ties = 0;
	for (let left = 0; left < length; ) {
		let right = left + 1;
		while (right < length && values[order[left]!] === values[order[right]!]) right++;
		const count = right - left;
		if (count === length) fail("BAD_ARGUMENTS", "All numbers in both samples are identical");
		ties += pow(count, 3) - count;
		for (let i = left; i < right; i++) ranks[order[i]!] = (left + right + 1) / 2;
		left = right;
	}
	return { ranks, correction: 1 - ties / (pow(length, 3) - length) };
}

const alternatives = ["two-sided", "less", "greater"];

/** `mann_whitney_utest(alternative, correct for continuity)` */
class MannWhitneyFunction extends SamplesFunction {
	readonly resultType: DataType = floatsType("u_statistic p_value");
	readonly #alternative: string;
	readonly #isCorrected: boolean;

	constructor({ name, types: argumentTypes, parameters }: Call) {
		super(name, argumentTypes);
		if (parameters.length > 2) wrongCount(`Aggregate function ${name} require two parameter or less`);
		const [alternative = "two-sided", correction = 1] = parameters;
		if (typeof alternative !== "string") {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Aggregate function ${name} require first parameter to be a string`);
		}
		if (!alternatives.includes(alternative)) {
			fail("BAD_ARGUMENTS", `Unknown parameter in aggregate function ${name}. It must be one of: 'two-sided', 'less', 'greater'`);
		}
		this.#alternative = alternative;
		if (!isIntegerParameter(correction) || correction < 0) {
			fail("ILLEGAL_TYPE_OF_ARGUMENT", `Aggregate function ${name} require second parameter to be a uint64`);
		}
		this.#isCorrected = BigInt(correction) !== 0n;
	}

	bind(args: readonly Column[]): RowStep<Samples> {
		const value = scaledReader(this.argumentTypes[0]!, args[0]!);
		const second = unsignedWords(this.argumentTypes[1]!, args[1]!);
		return ({ x, y }, row) => pushNumber((second[2 * row]! & 0xff) !== 0 ? y : x, value(row));
	}

	result({ x, y }: Samples, output: ColumnBuilder): void {
		const nx = x.size;
		const ny = y.size;
		if (nx === 0 || ny === 0) fail("BAD_ARGUMENTS", `Aggregate function ${this.name} require both samples to be non empty`);
		const { ranks, correction } = ranksOf(concatenated(x, y));
		let sum = 0;
		for (let i = 0; i < nx; i++) sum += ranks[i]!;
		const u1 = nx * ny + (nx * (nx + 1)) / 2 - sum;
		const u2 = nx * ny - u1;
		const mean = (nx * ny) / 2 + (this.#isCorrected ? 0.5 : 0);
		const deviation = Math.sqrt((correction * nx * ny * (nx + ny + 1)) / 12);
		const isTwoSided = this.#alternative === "two-sided";
		const score = ((isTwoSided ? Math.max(u1, u2) : this.#alternative === "less" ? u1 : u2) - mean) / deviation;
		const below = normalPart(isTwoSided ? Math.abs(score) : score);
		appendFloats(output, [u2, probability(isTwoSided ? 2 - 2 * below : 1 - below)]);
	}
}

/** Both samples in a row. Proton finds a value of the second by the rest of the division by the size of the first. */
function concatenated(x: NumberList, y: NumberList): Float64Array {
	const values = new Float64Array(x.size + y.size);
	for (let i = 0; i < x.size; i++) values[i] = x.get(i) as number;
	for (let i = x.size; i < values.length; i++) values[i] = y.get(i % x.size) as number;
	return values;
}

/** `rank_corr` */
class RankCorrelationFunction extends SamplesFunction {
	readonly resultType = types.float64;

	bind(args: readonly Column[]): RowStep<Samples> {
		const x = scaledReader(this.argumentTypes[0]!, args[0]!);
		const y = scaledReader(this.argumentTypes[1]!, args[1]!);
		return (state, row) => {
			pushNumber(state.x, x(row));
			pushNumber(state.y, y(row));
		};
	}

	result({ x, y }: Samples, output: ColumnBuilder): void {
		const [a, b] = [x, y].map((list) => ranksOf(Float64Array.from({ length: list.size }, (_, i) => list.get(i) as number)).ranks);
		const size = Math.min(x.size, y.size);
		let sum = 0;
		for (let i = 0; i < size; i++) sum += (a![i]! - b![i]!) * (a![i]! - b![i]!);
		output.append(1 - (sum * 6) / (size * (size * size - 1)));
	}
}

function numbersOnly(call: Call, codeName: "BAD_ARGUMENTS" | "NOT_IMPLEMENTED"): void {
	if (!twoArguments(call).every(isNumber)) fail(codeName, `Aggregate function ${call.name} only supports numerical types`);
}

export function registerStatisticalTests(): void {
	for (const name of ["student_ttest", "welch_ttest"]) {
		defineAggregate(name, (call) => {
			twoArguments(call);
			if (call.parameters.length > 1) wrongCount(`Aggregate function ${name} requires zero or one parameter.`);
			numbersOnly(call, "BAD_ARGUMENTS");
			return new TTestFunction(name, call.types, call.parameters);
		});
	}
	defineAggregate("mean_ztest", (call) => {
		twoArguments(call);
		if (call.parameters.length !== 3) wrongCount(`Aggregate function ${call.name} requires three parameter.`);
		numbersOnly(call, "BAD_ARGUMENTS");
		return new MeanZTestFunction(call.name, call.types, call.parameters);
	});
	defineAggregate(
		"analysis_of_variance",
		(call) => {
			noParameters(call);
			const [value, group] = twoArguments(call);
			if (!isNumber(value)) fail("BAD_ARGUMENTS", `Aggregate function ${call.name} only supports numerical argument types`);
			if (!/^uint(8|16|32|64)$/.test(group.id)) {
				fail("BAD_ARGUMENTS", `Second argument of aggregate function ${call.name} should be a native unsigned integer`);
			}
			return new AnalysisOfVarianceFunction(call.name, call.types);
		},
		{ aliases: "anova" },
	);
	defineAggregate("mann_whitney_utest", (call) => {
		numbersOnly(call, "NOT_IMPLEMENTED");
		return new MannWhitneyFunction(call);
	});
	defineAggregate("rank_corr", (call) => {
		twoArguments(call);
		noParameters(call);
		numbersOnly(call, "NOT_IMPLEMENTED");
		return new RankCorrelationFunction(call.name, call.types);
	});
}
