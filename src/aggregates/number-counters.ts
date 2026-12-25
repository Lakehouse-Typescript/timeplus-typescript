/** Exact counts of numbers, for `top_k_exact`. There can be many millions of them, so they are only put in order when somebody asks. */
import type { ColumnBuilder } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import { AllCounters, type Count, type NumberKeys, newKey } from "./counters.ts";
import { WordTable } from "./hash-tables.ts";
import { grown } from "./support.ts";

/** Fewer values than this are sorted even if only some of them are wanted. */
const FEW = 64;

/** Tells whether words are a zero with a sign, which is the same key as the other zero. */
const isNegativeZero = ({ isFloat, width }: NumberKeys, low: number, top: number): boolean =>
	isFloat && (width === 4 ? low === -2147483648 : low === 0 && top === -2147483648);

/** Counters for numbers with up to 64 bits, which are given as two words. */
export class NumberCounters {
	readonly #keys: NumberKeys;
	readonly #limit: number;
	#used = 0;
	/** Gives each value its number. */
	#table = new WordTable(4, "intHash64", true);
	/** The two words of each value, as it came first. */
	#words = new Int32Array(8);
	#counts = new Float64Array(4);
	/** When each value got its count. Of values with the same count the one that has it for longer is ahead. */
	#since = new Float64Array(4);
	#time = 0;
	/** The numbers of all values in order, until something changes. */
	#order: Uint32Array | undefined;
	/** Has everything once there are errors or counts that need more than 53 bits. Only states that were not made here have some. */
	#others: AllCounters | undefined;

	constructor(keys: NumberKeys, limit: number) {
		this.#keys = keys;
		this.#limit = limit;
	}

	get size(): number {
		return this.#others?.size ?? this.#table.size;
	}

	#leave(): AllCounters {
		if (this.#others) return this.#others;
		const all = new AllCounters(this.#keys, this.#limit, this.#used);
		const order = this.#sorted();
		all.fill(order.length, (i, key) => {
			this.#keys.load(this.#words[2 * order[i]!]!, this.#words[2 * order[i]! + 1]!, key);
			return this.#counts[order[i]!]!;
		});
		this.#others = all;
		this.#table = new WordTable(1, "intHash64", true);
		this.#order = undefined;
		return all;
	}

	add(low: number, top: number, count: Count): void {
		if (this.#others || typeof count !== "number" || !this.#count(low, top, count, true)) {
			const key = newKey();
			this.#keys.load(low, top, key);
			this.#leave().insert(key, count, 0);
		}
	}

	/** Returns false if the new count is too large. */
	#count(low: number, top: number, count: number, isLimited: boolean): boolean {
		const table = this.#table;
		const { width } = this.#keys;
		const isZero = isNegativeZero(this.#keys, low, top);
		const number = table.numberOf(isZero ? 0 : low, isZero ? 0 : top);
		if (number >= 0) {
			const sum = this.#counts[number]! + count;
			if (sum > Number.MAX_SAFE_INTEGER) return false;
			if (count === 0) return true;
			this.#counts[number] = sum;
			this.#since[number] = this.#time++;
			this.#order = undefined;
			return true;
		}
		if (isLimited) {
			if (this.#used + width > this.#limit) fail("ARGUMENT_OUT_OF_BOUND", "top_k_exact reached maxium memory");
			this.#used += width;
		}
		const next = table.size;
		table.add(isZero ? 0 : low, isZero ? 0 : top);
		if (next === this.#counts.length) {
			this.#counts = grown(this.#counts, next + 1);
			this.#since = grown(this.#since, next + 1);
			this.#words = grown(this.#words, 2 * this.#counts.length);
		}
		this.#words[2 * next] = low;
		this.#words[2 * next + 1] = top;
		this.#counts[next] = count;
		this.#since[next] = this.#time++;
		this.#order = undefined;
		return true;
	}

	#compare(a: number, b: number): number {
		return this.#counts[b]! - this.#counts[a]! || this.#since[a]! - this.#since[b]!;
	}

	#sorted(): Uint32Array {
		if (!this.#order) {
			this.#order = new Uint32Array(this.#table.size).map((_, i) => i);
			this.#order.sort((a, b) => this.#compare(a, b));
		}
		return this.#order;
	}

	/** The numbers of the first `count` values in order. */
	#first(count: number): Uint32Array {
		const { size } = this.#table;
		if (this.#order || size <= FEW || count > size / 4) return this.#sorted().subarray(0, count);
		// a heap with the last one of those that are ahead on top
		const heap = new Uint32Array(count);
		for (let i = 0; i < count; i++) heap[i] = i;
		for (let i = count >>> 1; i-- > 0; ) this.#sink(heap, i);
		const counts = this.#counts;
		let least = counts[heap[0]!]!;
		for (let i = count; i < size; i++) {
			if (counts[i]! < least || this.#compare(i, heap[0]!) > 0) continue;
			heap[0] = i;
			this.#sink(heap, 0);
			least = counts[heap[0]!]!;
		}
		return heap.sort((a, b) => this.#compare(a, b));
	}

	#sink(heap: Uint32Array, start: number): void {
		const number = heap[start]!;
		let at = start;
		for (;;) {
			let child = 2 * at + 1;
			if (child >= heap.length) break;
			if (child + 1 < heap.length && this.#compare(heap[child + 1]!, heap[child]!) > 0) child++;
			if (this.#compare(heap[child]!, number) <= 0) break;
			heap[at] = heap[child]!;
			at = child;
		}
		heap[at] = number;
	}

	/** Appends the first `count` values, with their counts if there is a column for them. */
	appendTop(count: number, values: ColumnBuilder, counts?: ColumnBuilder): void {
		if (this.#others) {
			this.#others.appendTop(count, values, counts);
			return;
		}
		const key = newKey();
		for (const number of this.#first(count)) {
			this.#keys.load(this.#words[2 * number]!, this.#words[2 * number + 1]!, key);
			this.#keys.append(key, values);
			counts?.append(BigInt(this.#counts[number]!));
		}
	}

	merge(other: NumberCounters): void {
		if (other.#others) {
			this.#leave().merge(other.#others);
			return;
		}
		const order = other.#sorted();
		for (let i = order.length; i-- > 0; ) {
			const number = order[i]!;
			this.add(other.#words[2 * number]!, other.#words[2 * number + 1]!, other.#counts[number]!);
		}
	}

	write(output: ByteWriter): void {
		if (this.#others) {
			this.#others.write(output);
			return;
		}
		output.varUInt(this.size);
		const key = newKey();
		for (const number of this.#sorted()) {
			key.low = this.#words[2 * number]!;
			key.top = this.#words[2 * number + 1]!;
			this.#keys.write(key, output);
			output.varUInt(this.#counts[number]!);
			output.varUInt(0);
		}
	}

	/** Reads into an empty list. Numbers that are read do not count for the limit. */
	read(input: ByteReader): this {
		const start = input.position;
		const size = input.varUInt();
		const key = newKey();
		for (let i = 0; i < size; i++) {
			this.#keys.read(input, key);
			const count = input.varUInt64();
			const error = input.varUInt64();
			const isUsual = error === 0n && count <= Number.MAX_SAFE_INTEGER && this.#count(key.low, key.top, Number(count), false);
			// a value that comes twice has two counters
			if (isUsual && this.#table.size === i + 1) continue;
			input.position = start;
			this.#others = new AllCounters(this.#keys, this.#limit).read(input);
			break;
		}
		return this;
	}

	clone(): NumberCounters {
		const copy = new NumberCounters(this.#keys, this.#limit);
		copy.#used = this.#used;
		copy.#table = this.#table.clone();
		copy.#words = this.#words.slice();
		copy.#counts = this.#counts.slice();
		copy.#since = this.#since.slice();
		copy.#time = this.#time;
		copy.#others = this.#others?.clone();
		return copy;
	}
}
