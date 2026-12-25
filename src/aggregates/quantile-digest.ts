/** `quantile_t_digest`: quantiles from centroids, which are fine at both ends and coarse in the middle. */
import type { Column } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import { type Levels, QuantileFunction, singlesOf, unsignedWords } from "./quantile-base.ts";
import { grown, type RowStep } from "./support.ts";
import type { NumberValue } from "./value-list.ts";

const EPSILON = Math.fround(0.01);
const MOST_CENTROIDS = 2048;
const MOST_UNMERGED = 2048;
const MOST_CENTROIDS_READ = 65536;

let spare: Int32Array = new Int32Array(0);
const counts = new Int32Array(1024);

/** Sorts centroids by their means, those with the same mean stay in their order. */
function sortCentroids(centroids: Float32Array, size: number): void {
	const words: Int32Array = new Int32Array(centroids.buffer, centroids.byteOffset, 2 * size);
	if (spare.length < words.length) spare = new Int32Array(2 * words.length);
	counts.fill(0);
	// floats sort like integers when the sign bit is turned, and all other bits as well for negative ones
	for (let i = 0; i < words.length; i += 2) {
		const bits = words[i]!;
		const key = bits ^ ((bits >> 31) | -0x80000000);
		words[i] = key;
		counts[key & 255]!++;
		counts[256 + ((key >>> 8) & 255)]!++;
		counts[512 + ((key >>> 16) & 255)]!++;
		counts[768 + (key >>> 24)]!++;
	}
	let from = words;
	let to = spare;
	for (let pass = 0; pass < 4; pass++) {
		const start = 256 * pass;
		let sum = 0;
		for (let i = start; i < start + 256; i++) {
			const count = counts[i]!;
			counts[i] = sum;
			sum += count;
		}
		for (let i = 0; i < words.length; i += 2) {
			const key = from[i]!;
			const place = 2 * counts[start + ((key >>> (8 * pass)) & 255)]!++;
			to[place] = key;
			to[place + 1] = from[i + 1]!;
		}
		[from, to] = [to, from];
	}
	for (let i = 0; i < words.length; i += 2) {
		const key = words[i]!;
		words[i] = key ^ (~(key >> 31) | -0x80000000);
	}
}

/** Two means can be put together if none of them is infinite, or if they are the same. */
const canBeMerged = (a: number, b: number): boolean => a === b || (Math.abs(a) !== Infinity && Math.abs(b) !== Infinity);

/** The point at `x` on the line from (x1, y1) to (x2, y2). */
function interpolate(x: number, x1: number, y1: number, x2: number, y2: number): number {
	const k = Math.fround(Math.fround(Math.fround(x) - Math.fround(x1)) / Math.fround(Math.fround(x2) - Math.fround(x1)));
	return Math.fround((1 - k) * y1 + k * y2);
}

class Digest {
	/** The mean and the count of each centroid. */
	centroids: Float32Array;
	size = 0;
	count = 0;
	unmerged = 0;

	constructor(centroids: Float32Array = new Float32Array(8)) {
		this.centroids = centroids;
	}

	add(mean: number, count: number): void {
		const { size } = this;
		if (2 * size >= this.centroids.length) this.centroids = grown(this.centroids, 2 * size + 2);
		this.centroids[2 * size] = mean;
		this.centroids[2 * size + 1] = count;
		this.size = size + 1;
		this.count += count;
		if (++this.unmerged > MOST_UNMERGED) this.compress();
	}

	merge(other: Digest): void {
		const { centroids, size } = other;
		for (let i = 0; i < size; i++) this.add(centroids[2 * i]!, centroids[2 * i + 1]!);
	}

	compress(): void {
		if (this.unmerged > 0 || this.size > MOST_CENTROIDS) {
			sortCentroids(this.centroids, this.size);
			this.#compressSorted();
			this.unmerged = 0;
		}
		if (this.size > MOST_CENTROIDS) this.#compressMore();
	}

	/** Puts neighbours together while the sum of their counts is small enough for the place where they are. */
	#compressSorted(): void {
		const { centroids, size, count } = this;
		const factor = count * EPSILON * 4;
		let left = 0;
		let sum = 0;
		let mean = centroids[0]!;
		let own = centroids[1]!;
		for (let right = 2; right < 2 * size; right += 2) {
			const nextMean = centroids[right]!;
			const nextCount = centroids[right + 1]!;
			const before = (sum + own * 0.5) / count;
			const after = (sum + own + nextCount * 0.5) / count;
			const error = Math.min(before * (1 - before), after * (1 - after));
			if (own + nextCount <= factor * error && canBeMerged(mean, nextMean)) {
				own += nextCount;
				if (nextMean !== mean) mean += (nextCount * (nextMean - mean)) / own;
				centroids[left] = mean;
				centroids[left + 1] = own;
			} else {
				sum += centroids[left + 1]!;
				left += 2;
				centroids[left] = nextMean;
				centroids[left + 1] = nextCount;
				mean = nextMean;
				own = nextCount;
			}
		}
		this.count = sum + own;
		this.size = left / 2 + 1;
	}

	/** Puts neighbours together until there are few enough, wherever they are. */
	#compressMore(): void {
		const { centroids, size } = this;
		const batch = Math.floor((size + MOST_CENTROIDS - 1) / MOST_CENTROIDS);
		let left = 0;
		let sum = 0;
		let mean = centroids[0]!;
		let own = centroids[1]!;
		let place = 0;
		for (let right = 2; right < 2 * size; right += 2) {
			const nextMean = centroids[right]!;
			const nextCount = centroids[right + 1]!;
			if (place < batch - 1) {
				own += nextCount;
				if (nextMean !== mean) mean += (nextCount * (nextMean - mean)) / own;
				centroids[left] = mean;
				centroids[left + 1] = own;
				place++;
			} else {
				if (!Number.isNaN(centroids[left]!)) {
					sum += centroids[left + 1]!;
					left += 2;
				}
				centroids[left] = nextMean;
				centroids[left + 1] = nextCount;
				mean = nextMean;
				own = nextCount;
				place = 0;
			}
		}
		const isWhole = !Number.isNaN(centroids[left]!);
		this.count = isWhole ? sum + own : sum;
		this.size = left / 2 + (isWhole ? 1 : 0);
	}

	/** The quantiles of levels, which are given from the lowest to the highest. */
	quantiles(levels: readonly number[]): number[] {
		this.compress();
		const { centroids, size, count } = this;
		const results: number[] = [];
		if (size === 1) return levels.map(() => centroids[0]!);
		let beforeX = 0;
		let sum = 0;
		let beforeMean = centroids[0]!;
		let beforeCount = centroids[1]!;
		let x = levels[0]! * count;
		for (let i = 0; i < 2 * size; i += 2) {
			const mean = centroids[i]!;
			const own = centroids[i + 1]!;
			const currentX = sum + own * 0.5;
			// a centroid of one value stands at its place and not for the space around it
			const left = beforeX + (beforeCount === 1 ? 0.5 : 0);
			const right = currentX - (own === 1 ? 0.5 : 0);
			while (currentX >= x) {
				results.push(x <= left ? beforeMean : x >= right ? mean : interpolate(x, left, beforeMean, right, mean));
				if (results.length === levels.length) return results;
				x = levels[results.length]! * count;
			}
			sum = Math.fround(sum + own);
			beforeMean = mean;
			beforeCount = own;
			beforeX = currentX;
		}
		while (results.length < levels.length) results.push(centroids[2 * size - 2]!);
		return results;
	}

	clone(): Digest {
		const copy = new Digest(this.centroids.slice(0, Math.max(8, 2 * this.size)));
		copy.size = this.size;
		copy.count = this.count;
		copy.unmerged = this.unmerged;
		return copy;
	}
}

/** `quantile_t_digest` */
export class DigestFunction extends QuantileFunction<Digest> {
	create(): Digest {
		return new Digest();
	}

	bind(args: readonly Column[]): RowStep<Digest> {
		const singles = singlesOf(args[0]!);
		return (state, row) => {
			const value = singles[row]!;
			if (!Number.isNaN(value)) state.add(value, 1);
		};
	}

	merge(state: Digest, other: Digest): void {
		state.merge(other);
	}

	protected one(state: Digest, level: number): NumberValue {
		if (state.size === 0) return this.nothing;
		const [value] = state.quantiles([level]) as [number];
		const result = this.fromFloat(value);
		if (this.returnsValues && result !== value) fail("DECIMAL_OVERFLOW", "Numeric overflow");
		return result;
	}

	protected all(state: Digest, { levels, order }: Levels): NumberValue[] {
		if (state.size === 0) return Array.from(levels, () => this.nothing);
		const results = new Array<NumberValue>(levels.length);
		state.quantiles(order.map((index) => levels[index]!)).forEach((value, i) => {
			results[order[i]!] = this.fromFloat(value);
		});
		return results;
	}

	serialize(state: Digest, output: ByteWriter): void {
		state.compress();
		output.varUInt(state.size);
		output.append(new Uint8Array(state.centroids.buffer, state.centroids.byteOffset, 8 * state.size));
	}

	deserialize(input: ByteReader): Digest {
		const size = input.varUInt();
		if (size > MOST_CENTROIDS_READ) fail("TOO_LARGE_ARRAY_SIZE", "Too large t-digest centroids size");
		const state = new Digest(new Float32Array(Math.max(8, 2 * size)));
		const { centroids } = state;
		new Uint8Array(centroids.buffer).set(input.take(8 * size));
		for (let i = 0; i < 2 * size; i += 2) {
			const mean = centroids[i]!;
			const count = centroids[i + 1]!;
			if (!(count > 0)) {
				const text = Number.isFinite(mean) ? mean.toFixed(6) : String(mean).replace("Infinity", "inf").toLowerCase();
				fail("CANNOT_PARSE_INPUT_ASSERTION_FAILED", `Invalid centroid ${count}:${text}`);
			}
			if (Number.isNaN(mean)) continue;
			state.count += count;
			centroids[2 * state.size] = mean;
			centroids[2 * state.size++ + 1] = count;
		}
		state.compress();
		return state;
	}

	override clone(state: Digest): Digest {
		return state.clone();
	}
}

/** `quantile_t_digest_weighted` */
export class WeightedDigestFunction extends DigestFunction {
	override bind(args: readonly Column[]): RowStep<Digest> {
		const singles = singlesOf(args[0]!);
		const words = unsignedWords(this.argumentTypes[1]!, args[1]!);
		const weights = singlesOf({
			kind: "u64",
			data: new BigUint64Array(words.buffer, words.byteOffset, words.length / 2),
		} as unknown as Column);
		return (state, row) => {
			const value = singles[row]!;
			if (!Number.isNaN(value) && weights[row]! !== 0) state.add(value, weights[row]!);
		};
	}
}
