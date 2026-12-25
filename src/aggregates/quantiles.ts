/** Quantiles from samples and from all values. */
import type { Column, ColumnVector } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError, fail } from "../common/errors.ts";
import { intHash64Words } from "../common/hash/index.ts";
import type { GroupedStates } from "./aggregate-function.ts";
import {
	defineQuantile,
	defineQuantiles,
	eachLevel,
	type Levels,
	type QuantileFamily,
	QuantileFunction,
	type QuantileOptions,
	readSize,
	unsignedWords,
	writeSize,
} from "./quantile-base.ts";
import { DigestFunction, WeightedDigestFunction } from "./quantile-digest.ts";
import { TimingFunction } from "./quantile-timing.ts";
import { BrainFloatFunction, WeightedFunction } from "./quantile-weighted.ts";
import { Pcg32 } from "./random.ts";
import { BoundStates, type RowStep } from "./support.ts";
import { isFloatKind, type NumberKind, NumberList, type NumberValue, numberValues, readNumber, toFloat, zeroOf } from "./value-list.ts";

/** How many samples there are at most. */
const SAMPLES = 8192;

/** The value at a place that lies between two of the sorted values. */
function interpolated(samples: NumberList, level: number): number {
	const { size } = samples;
	const index = Math.max(0, Math.min(size - 1, level * (size - 1)));
	const left = Math.floor(index);
	const right = left + 1;
	if (right === size) return toFloat(samples.get(left));
	return toFloat(samples.get(left)) * (right - index) + toFloat(samples.get(right)) * (index - left);
}

/** Keeps all values up to a number; then each new one takes the place of another by chance. */
class Reservoir {
	readonly limit: number;
	readonly samples: NumberList;
	readonly random: Pcg32;
	total = 0;
	#isSorted = false;

	constructor(samples: NumberList, limit = SAMPLES, random: Pcg32 = new Pcg32(123456n)) {
		this.samples = samples;
		this.limit = limit;
		this.random = random;
	}

	/** Counts a value and gives the place where it belongs, or -1 if it is not taken. */
	place(): number {
		this.#isSorted = false;
		this.total++;
		if (this.samples.size < this.limit) return this.samples.size;
		const place = this.random.below(this.total);
		return place < this.limit ? place : -1;
	}

	insert(value: NumberValue): void {
		const place = this.place();
		if (place === this.samples.size) this.samples.push(value);
		else if (place >= 0) this.samples.set(place, value);
	}

	at(level: number): number {
		if (!this.#isSorted) this.samples.sort();
		this.#isSorted = true;
		return interpolated(this.samples, level);
	}

	/** Gives the reservoir with the samples of both. */
	merge(other: Reservoir): Reservoir {
		if (this.limit !== other.limit) throw new DbError("POCO_EXCEPTION", "Cannot merge ReservoirSampler's with different sample_count");
		this.#isSorted = false;
		const { samples } = other;
		if (other.total <= this.limit) {
			for (let i = 0; i < samples.size; i++) this.insert(samples.get(i));
			return this;
		}
		if (this.total <= this.limit) {
			const result = new Reservoir(samples.clone(), this.limit, this.random);
			result.total = other.total;
			for (let i = 0; i < this.samples.size; i++) result.insert(this.samples.get(i));
			return result;
		}
		this.total += other.total;
		const step = this.total / other.total;
		if (step * 2 >= this.limit) {
			const place = this.random.below(Math.trunc(step));
			if (place < this.limit) this.samples.set(place, samples.get(place));
		} else {
			for (let i = 0; i < this.limit; i += step) this.samples.set(Math.trunc(i), samples.get(Math.trunc(i)));
		}
		return this;
	}

	clone(): Reservoir {
		const copy = new Reservoir(this.samples.clone(), this.limit, this.random.clone());
		copy.total = this.total;
		copy.#isSorted = this.#isSorted;
		return copy;
	}
}

interface ReservoirState {
	data: Reservoir;
}

/** `quantile`, `quantiles`, `p90`, `p95` and `p99` */
class ReservoirFunction extends QuantileFunction<ReservoirState> {
	create(): ReservoirState {
		return { data: new Reservoir(new NumberList(this.kind)) };
	}

	bind(args: readonly Column[]): RowStep<ReservoirState> {
		if (isFloatKind(this.kind)) {
			const { data } = args[0] as ColumnVector;
			return (state, row) => {
				const value = data[row] as number;
				if (!Number.isNaN(value)) state.data.insert(value);
			};
		}
		const read = numberValues(args[0]!, this.kind);
		return ({ data }, row) => {
			// most values are not taken when there are many, so they are only read here
			const place = data.place();
			if (place === data.samples.size) data.samples.push(read(row));
			else if (place >= 0) data.samples.set(place, read(row));
		};
	}

	merge(state: ReservoirState, other: ReservoirState): void {
		state.data = state.data.merge(other.data);
	}

	protected one({ data }: ReservoirState, level: number): NumberValue {
		return data.samples.size === 0 ? this.nothing : this.fromFloat(data.at(level));
	}

	protected all(state: ReservoirState, levels: Levels): NumberValue[] {
		return eachLevel(levels, (level) => this.one(state, level));
	}

	serialize({ data }: ReservoirState, output: ByteWriter): void {
		writeSize(output, data.limit);
		writeSize(output, data.total);
		data.random.write(output);
		data.samples.write(output);
	}

	deserialize(input: ByteReader): ReservoirState {
		const limit = readSize(input);
		const total = readSize(input);
		const random = new Pcg32().read(input);
		const data = new Reservoir(new NumberList(this.kind, 0).read(input, Math.min(limit, total)), limit, random);
		data.total = total;
		return { data };
	}

	override clone({ data }: ReservoirState): ReservoirState {
		return { data: data.clone() };
	}
}

/** Values that the hash of another argument has chosen. */
interface ChosenState {
	values: NumberList;
	hashes: NumberList;
	total: number;
	/** Only hashes that end with so many zero bits stay. */
	skip: number;
	isSorted: boolean;
}

const isSkipped = (hash: number, skip: number): boolean => (hash & (skip === 32 ? -1 : (1 << skip) - 1)) !== 0;

/** `quantile_deterministic` */
class DeterministicFunction extends QuantileFunction<ChosenState> {
	create(): ChosenState {
		return { values: new NumberList(this.kind), hashes: new NumberList("u32"), total: 0, skip: 0, isSorted: false };
	}

	bind(args: readonly Column[]): RowStep<ChosenState> {
		const read = numberValues(args[0]!, this.kind);
		const words = unsignedWords(this.argumentTypes[1]!, args[1]!);
		return (state, row) => {
			const value = read(row);
			if (Number.isNaN(value)) return;
			this.#insert(state, value, intHash64Words(words[2 * row]!, words[2 * row + 1]!) >>> 0);
			state.total++;
		};
	}

	#insert(state: ChosenState, value: NumberValue, hash: number): void {
		state.isSorted = false;
		if (isSkipped(hash, state.skip)) return;
		while (state.values.size >= SAMPLES) {
			this.#thinOut(state, state.skip + 1);
			if (isSkipped(hash, state.skip)) return;
		}
		state.values.push(value);
		state.hashes.push(hash);
	}

	#thinOut(state: ChosenState, skip: number): void {
		if (skip > 32) fail("MEMORY_LIMIT_EXCEEDED", "skip_degree exceeds maximum value");
		state.skip = skip;
		const { values, hashes } = state;
		let kept = 0;
		for (let i = 0; i < values.size; i++) {
			const hash = hashes.get(i);
			if (isSkipped(hash as number, skip)) continue;
			values.set(kept, values.get(i));
			hashes.set(kept++, hash);
		}
		values.truncate(kept);
		hashes.truncate(kept);
	}

	merge(state: ChosenState, other: ChosenState): void {
		state.isSorted = false;
		if (state.skip < other.skip) this.#thinOut(state, other.skip);
		const { size } = other.values;
		for (let i = 0; i < size; i++) this.#insert(state, other.values.get(i), other.hashes.get(i) as number);
		state.total += other.total;
	}

	/** Sorts by the values and then by the hashes. */
	#sort(state: ChosenState): void {
		if (state.isSorted) return;
		const { values, hashes } = state;
		const order = Uint32Array.from({ length: values.size }, (_, i) => i).sort((a, b) => {
			const x = values.get(a);
			const y = values.get(b);
			return x < y ? -1 : x > y ? 1 : (hashes.get(a) as number) - (hashes.get(b) as number);
		});
		const sorted = this.create();
		for (const i of order) {
			sorted.values.push(values.get(i));
			sorted.hashes.push(hashes.get(i));
		}
		state.values = sorted.values;
		state.hashes = sorted.hashes;
		state.isSorted = true;
	}

	protected one(state: ChosenState, level: number): NumberValue {
		if (state.values.size === 0) return this.nothing;
		this.#sort(state);
		return this.fromFloat(interpolated(state.values, level));
	}

	protected all(state: ChosenState, levels: Levels): NumberValue[] {
		return eachLevel(levels, (level) => this.one(state, level));
	}

	serialize({ values, hashes, total }: ChosenState, output: ByteWriter): void {
		writeSize(output, values.size);
		writeSize(output, total);
		for (let i = 0; i < values.size; i++) {
			const start = output.length;
			values.writeAt(i, output);
			// the hash starts at a place that is divisible by 4, and a pair with a wide value fills up 8 bytes
			while ((output.length - start) % 4 !== 0) output.u8(0);
			output.u32(hashes.get(i) as number);
			if (output.length - start > 8) output.u32(0);
		}
	}

	deserialize(input: ByteReader): ChosenState {
		const state = this.create();
		const size = readSize(input);
		state.total = readSize(input);
		for (let i = 0; i < Math.min(size, state.total); i++) {
			const start = input.position;
			state.values.push(readNumber(this.kind, input));
			while ((input.position - start) % 4 !== 0) input.u8();
			state.hashes.push(input.u32());
			if (input.position - start > 8) input.u32();
		}
		return state;
	}

	override clone({ values, hashes, total, skip, isSorted }: ChosenState): ChosenState {
		return { values: values.clone(), hashes: hashes.clone(), total, skip, isSorted };
	}
}

/** Takes the rows of one group in as a whole. */
class AllValuesGroups extends BoundStates<NumberList> {
	override addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		if (delta) super.addToOne(group, args, start, end, delta);
		else this.states[group]!.pushRows(args[0]!, start, end);
	}
}

/** Base of the functions that keep all values. */
abstract class AllValuesFunction extends QuantileFunction<NumberList> {
	create(): NumberList {
		return new NumberList(this.kind);
	}

	bind(args: readonly Column[]): RowStep<NumberList> {
		const read = numberValues(args[0]!, this.kind);
		return (state, row) => {
			const value = read(row);
			if (!Number.isNaN(value)) state.push(value);
		};
	}

	override createGroups(): GroupedStates<NumberList> {
		return new AllValuesGroups(this);
	}

	merge(state: NumberList, other: NumberList): void {
		state.pushAll(other);
	}

	serialize(state: NumberList, output: ByteWriter): void {
		output.varUInt(state.size);
		state.write(output);
	}

	deserialize(input: ByteReader): NumberList {
		return new NumberList(this.kind, 0).read(input, input.varUInt());
	}

	override clone(state: NumberList): NumberList {
		return state.clone();
	}
}

/** Which place among the sorted values a level stands for. */
type PlaceOf = (level: number, size: number) => number;

const usualPlace: PlaceOf = (level, size) => (level < 1 ? Math.trunc(level * size) : size - 1);
const lowPlace: PlaceOf = (level, size) => (level === 0.5 ? Math.floor((size - 1) / 2) : usualPlace(level, size));
const highPlace: PlaceOf = (level, size) => (level === 0.5 ? Math.floor(size / 2) : usualPlace(level, size));

/** `quantile_exact`, `quantile_exact_low` and `quantile_exact_high`: one of the values. */
class ExactFunction extends AllValuesFunction {
	readonly #placeOf: PlaceOf;

	constructor(options: QuantileOptions, placeOf: PlaceOf) {
		super(options);
		this.#placeOf = placeOf;
	}

	#from(state: NumberList, start: number, place: number): NumberValue {
		state.select(start, place);
		return state.get(place);
	}

	protected one(state: NumberList, level: number): NumberValue {
		return state.size === 0 ? this.nothing : this.#from(state, 0, this.#placeOf(level, state.size));
	}

	protected all(state: NumberList, levels: Levels): NumberValue[] {
		if (state.size === 0) return Array.from(levels.levels, () => zeroOf(this.kind));
		let start = 0;
		return eachLevel(levels, (level) => {
			const place = this.#placeOf(level, state.size);
			const value = this.#from(state, start, place);
			start = place;
			return value;
		});
	}
}

/** The difference of two values in their own type. */
function difference(kind: NumberKind, a: NumberValue, b: NumberValue): number {
	if (typeof a === "bigint") return Number(kind === "i64" ? BigInt.asIntN(64, a - (b as bigint)) : a - (b as bigint));
	const result = a - (b as number);
	return kind === "f32" ? Math.fround(result) : kind === "i32" ? result | 0 : result;
}

/** `quantile_exact_exclusive` and `quantile_exact_inclusive`: a place between two values. */
class InterpolatedFunction extends AllValuesFunction {
	readonly #isExclusive: boolean;

	constructor(options: QuantileOptions, isExclusive: boolean) {
		super(options);
		this.#isExclusive = isExclusive;
	}

	protected one(state: NumberList, level: number): NumberValue {
		return this.#between(state, level, 0)[0];
	}

	protected all(state: NumberList, levels: Levels): NumberValue[] {
		let start = 0;
		return eachLevel(levels, (level) => {
			const [value, place] = this.#between(state, level, start);
			start = place;
			return value;
		});
	}

	/** Gives the value and the place from which the values for higher levels are looked for. */
	#between(state: NumberList, level: number, start: number): [value: number, place: number] {
		const { size } = state;
		if (size === 0) return [Number.NaN, 0];
		if (this.#isExclusive && (level === 0 || level === 1)) {
			fail("BAD_ARGUMENTS", "QuantileExactExclusive cannot interpolate for the percentiles 1 and 0");
		}
		// counted from 1
		const exact = this.#isExclusive ? level * (size + 1) : level * (size - 1) + 1;
		const next = Math.trunc(exact);
		// Proton takes the last and the first value as they lie, without a look for the greatest and the least
		if (next >= size) return [toFloat(state.get(size - 1)), start];
		if (next < 1) return [toFloat(state.get(0)), start];
		state.select(start, next - 1);
		const value = state.get(next - 1);
		const least = state.leastFrom(next);
		const step = this.many && !this.#isExclusive ? toFloat(least) - toFloat(value) : difference(this.kind, least, value);
		return [toFloat(value) + (exact - next) * step, next - 1];
	}
}

const families: readonly QuantileFamily[] = [
	{
		name: "quantile_deterministic",
		aliases: "median_deterministic",
		result: "float64",
		wide: true,
		second: true,
		make: (options) => new DeterministicFunction(options),
	},
	{
		name: "quantile_exact",
		aliases: "median_exact",
		result: "value",
		wide: true,
		decimals: true,
		make: (options) => new ExactFunction(options, usualPlace),
	},
	{
		name: "quantile_exact_low",
		aliases: "median_exact_low",
		result: "value",
		decimals: true,
		make: (options) => new ExactFunction(options, lowPlace),
	},
	{
		name: "quantile_exact_high",
		aliases: "median_exact_high",
		result: "value",
		decimals: true,
		fewArguments: true,
		make: (options) => new ExactFunction(options, highPlace),
	},
	{
		name: "quantile_exact_exclusive",
		result: "float64",
		alwaysFloat: true,
		make: (options) => new InterpolatedFunction(options, true),
	},
	{
		name: "quantile_exact_inclusive",
		result: "float64",
		alwaysFloat: true,
		fewArguments: true,
		make: (options) => new InterpolatedFunction(options, false),
	},
	{
		name: "quantile_exact_weighted",
		aliases: "median_exact_weighted",
		result: "value",
		wide: true,
		decimals: true,
		second: true,
		make: (options) => new WeightedFunction(options),
	},
	{
		name: "quantile_b_float16",
		aliases: "median_bfloat16",
		result: "float64",
		make: (options) => new BrainFloatFunction(options),
	},
	{
		name: "quantile_b_float16_weighted",
		aliases: "median_bfloat16_weighted",
		result: "float64",
		second: true,
		fewArguments: true,
		strict: true,
		make: (options) => new BrainFloatFunction(options),
	},
	{
		name: "quantile_t_digest",
		aliases: "median_tdigest",
		result: "float32",
		make: (options) => new DigestFunction(options),
	},
	{
		name: "quantile_t_digest_weighted",
		aliases: "median_tdigest_weighted",
		result: "float32",
		second: true,
		make: (options) => new WeightedDigestFunction(options),
	},
	{
		name: "quantile_timing",
		aliases: "median_timing",
		result: "float32",
		alwaysFloat: true,
		fewArguments: true,
		make: (options) => new TimingFunction(options, false),
	},
	{
		name: "quantile_timing_weighted",
		aliases: "median_timing_weighted",
		result: "float32",
		alwaysFloat: true,
		second: true,
		make: (options) => new TimingFunction(options, true),
	},
];

export function registerQuantiles(): void {
	const usual: QuantileFamily = {
		name: "quantile",
		aliases: "median",
		result: "float64",
		wide: true,
		decimals: true,
		fewArguments: true,
		make: (options) => new ReservoirFunction(options),
	};
	defineQuantiles(usual);
	const { aliases, ...fixed } = usual;
	for (const name of ["p90", "p95", "p99"]) defineQuantile(name, fixed);
	for (const family of families) defineQuantiles(family);
}
