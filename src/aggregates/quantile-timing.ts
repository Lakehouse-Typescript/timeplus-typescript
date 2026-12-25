/** `quantile_timing`: quantiles of times in milliseconds, which are exact for up to 5670 values or below 1024. */
import type { Column, ColumnVector } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { intHash32Words } from "../common/hash/index.ts";
import { eachLevel, type Levels, QuantileFunction, type QuantileOptions, readSize, unsignedWords, writeSize } from "./quantile-base.ts";
import { Weights } from "./quantile-weighted.ts";
import type { RowStep } from "./support.ts";
import { NumberList, type NumberValue } from "./value-list.ts";

const TINY = 1;
const MEDIUM = 2;
const LARGE = 3;

/** How many values the smallest kind of states takes. */
const TINY_SIZE = 31;
/** From this number of values on they are only counted. */
const MEDIUM_SIZE = 5672;
/** Greater values count as this one. */
const GREATEST = 30000;
/** Values below this one are counted one by one, others in steps of 16. */
const EXACT = 1024;
const STEP = 16;
const BUCKETS = EXACT + (GREATEST - EXACT) / STEP;

class Timing {
	kind = TINY;
	values = new NumberList("u16");
	/** For large states: how many values each bucket has, and at the end how many there are in all. */
	counts: Weights | undefined;

	#toLarge(): void {
		const { values } = this;
		this.kind = LARGE;
		this.counts = new Weights(BUCKETS + 1);
		for (let i = 0; i < values.size; i++) this.#count(values.get(i) as number, 1, 0);
		values.truncate(0);
	}

	#count(value: number, low: number, top: number): void {
		const counts = this.counts!;
		counts.add(BUCKETS, low, top);
		if (value < GREATEST) counts.add(value < EXACT ? value : EXACT + ((value - EXACT) >> 4), low, top);
	}

	insert(value: number): void {
		const { size } = this.values;
		if (this.kind !== LARGE) {
			if (this.kind === TINY && size === TINY_SIZE) this.kind = MEDIUM;
			if (this.kind === TINY || size < MEDIUM_SIZE) {
				this.values.push(value);
				return;
			}
			this.#toLarge();
		}
		this.#count(value, 1, 0);
	}

	/** Takes a value in as often as the two words of the weight say. */
	insertWeighted(value: number, low: number, top: number): void {
		if (this.kind === TINY && top === 0 && low >= 0 && low < TINY_SIZE && this.values.size + low <= TINY_SIZE) {
			for (let i = 0; i < low; i++) this.values.push(value);
			return;
		}
		if (this.kind !== LARGE) this.#toLarge();
		this.#count(value, low, top);
	}

	merge(other: Timing): void {
		if (this.kind === TINY && other.kind === TINY && this.values.size + other.values.size <= TINY_SIZE) {
			this.values.pushAll(other.values);
			return;
		}
		if (this.kind !== LARGE && other.kind === LARGE) this.#toLarge();
		if (this.kind !== LARGE) {
			this.kind = MEDIUM;
			this.values.pushAll(other.values);
			if (this.values.size >= MEDIUM_SIZE) this.#toLarge();
		} else if (other.kind === LARGE) {
			for (let i = 0; i <= BUCKETS; i++) this.counts!.addFrom(i, other.counts!, i);
		} else {
			for (let i = 0; i < other.values.size; i++) this.#count(other.values.get(i) as number, 1, 0);
		}
	}

	get isEmpty(): boolean {
		return this.kind === LARGE ? this.counts!.isZero(BUCKETS) : this.values.size === 0;
	}

	quantiles(levels: Levels): number[] {
		if (this.kind === LARGE) return this.#fromCounts(levels);
		const { values } = this;
		const { size } = values;
		if (this.kind === TINY) values.sort();
		let start = 0;
		return eachLevel(levels, (level) => {
			const place = level < 1 ? Math.trunc(level * size) : size - 1;
			if (this.kind === MEDIUM) values.select(start, place);
			start = place;
			return values.get(place);
		}) as number[];
	}

	#fromCounts({ levels, order }: Levels): number[] {
		const counts = this.counts!;
		const total = counts.get(BUCKETS);
		const results = new Array<number>(levels.length).fill(GREATEST);
		let at = 0;
		let reached = 0;
		for (let i = 0; i < BUCKETS; i++) {
			if (counts.isZero(i)) continue;
			reached += counts.get(i);
			while (reached >= Math.ceil(total * levels[order[at]!]!)) {
				results[order[at]!] = valueOf(i);
				if (++at === levels.length) return results;
			}
		}
		return results;
	}

	/** With few values, only the buckets that are not empty are written. */
	get #isSparse(): boolean {
		return this.counts!.doubled(BUCKETS) <= BUCKETS;
	}

	write(output: ByteWriter): void {
		output.u8(this.kind);
		if (this.kind === LARGE) {
			const counts = this.counts!;
			counts.write(BUCKETS, output);
			const isSparse = this.#isSparse;
			for (let bucket = 0; bucket < BUCKETS; bucket++) {
				if (isSparse && counts.isZero(bucket)) continue;
				if (isSparse) output.u16(bucket);
				counts.write(bucket, output);
			}
			if (isSparse) output.u16(GREATEST);
			return;
		}
		if (this.kind === TINY) output.u16(this.values.size);
		else writeSize(output, this.values.size);
		this.values.write(output);
	}

	read(input: ByteReader): this {
		const kind = input.u8();
		if (kind === TINY) this.values.read(input, input.u16());
		else if (kind === MEDIUM) {
			this.kind = MEDIUM;
			this.values.read(input, readSize(input));
		} else if (kind === LARGE) {
			this.#toLarge();
			const counts = this.counts!;
			counts.set(BUCKETS, input.u32(), input.u32());
			if (this.#isSparse) {
				for (let bucket = input.u16(); bucket !== GREATEST; bucket = input.u16()) counts.set(bucket, input.u32(), input.u32());
			} else {
				for (let i = 0; i < BUCKETS; i++) counts.set(i, input.u32(), input.u32());
			}
		}
		return this;
	}

	clone(): Timing {
		const copy = new Timing();
		copy.kind = this.kind;
		copy.values = this.values.clone();
		copy.counts = this.counts?.clone();
		return copy;
	}
}

/** The value that stands for a bucket. In wide buckets it is any of theirs, so that not all results are even. */
function valueOf(bucket: number): number {
	if (bucket < EXACT) return bucket;
	const index = bucket - EXACT;
	return index * STEP + EXACT + (((intHash32Words(index, 0) >>> 0) % STEP) - STEP / 2);
}

/** `quantile_timing` and `quantile_timing_weighted` */
export class TimingFunction extends QuantileFunction<Timing> {
	readonly #isWeighted: boolean;

	constructor(options: QuantileOptions, isWeighted: boolean) {
		super(options);
		this.#isWeighted = isWeighted;
	}

	create(): Timing {
		return new Timing();
	}

	bind(args: readonly Column[]): RowStep<Timing> {
		const { data, kind } = args[0] as ColumnVector;
		const words = kind === "u64" || kind === "i64" ? new Int32Array(data.buffer, data.byteOffset, data.length * 2) : undefined;
		// nan, negative values and those above the greatest signed integer do not count
		const read = words
			? (row: number) => (words[2 * row + 1]! < 0 ? -1 : words[2 * row + 1]! > 0 ? GREATEST : Math.min(words[2 * row]! >>> 0, GREATEST))
			: (row: number) => {
					const value = data[row] as number;
					return value >= 0 && value <= 2 ** 63 ? Math.min(Math.trunc(value), GREATEST) : -1;
				};
		const weights = this.#isWeighted ? unsignedWords(this.argumentTypes[1]!, args[1]!) : undefined;
		return (state, row) => {
			const value = read(row);
			if (value < 0) return;
			if (weights) state.insertWeighted(value, weights[2 * row]!, weights[2 * row + 1]!);
			else state.insert(value);
		};
	}

	merge(state: Timing, other: Timing): void {
		state.merge(other);
	}

	protected one(state: Timing, level: number): NumberValue {
		return this.all(state, { levels: Float64Array.of(level), order: [0] })[0]!;
	}

	protected all(state: Timing, levels: Levels): NumberValue[] {
		return state.isEmpty ? Array.from(levels.levels, () => Number.NaN) : state.quantiles(levels);
	}

	serialize(state: Timing, output: ByteWriter): void {
		state.write(output);
	}

	deserialize(input: ByteReader): Timing {
		return new Timing().read(input);
	}

	override clone(state: Timing): Timing {
		return state.clone();
	}
}
