import { unstableSort } from "../processors/sort/unstable.ts";

/** Closed intervals between numbers, many small sets of them. For each set there is a tree that finds those around a point. */
export class IntervalTrees {
	readonly #left: Int32Array;
	readonly #right: Int32Array;
	/** By set its first node; one more at the end. Children of node `i` of a set are `2i + 1` and `2i + 2`. */
	readonly #firstNodes: Uint32Array;
	/** By node where its intervals begin in {@link #sorted}, how many there are, and the point that is in all of them. */
	readonly #starts: number[] = [];
	readonly #counts: number[] = [];
	readonly #middles: number[] = [];
	/** The intervals of each node by their left end, and then again by their right end, the greatest first. */
	readonly #sorted: Uint32Array;

	/** `setOf` says to which set each interval belongs. All left ends must be at or before the right ones; others have the set -1. */
	constructor(setOf: Int32Array, left: Int32Array, right: Int32Array, sets: number) {
		this.#left = left;
		this.#right = right;
		this.#firstNodes = new Uint32Array(sets + 1);
		const starts = new Uint32Array(sets + 1);
		let count = 0;
		for (const set of setOf) {
			if (set < 0) continue;
			starts[set + 1]!++;
			count++;
		}
		for (let set = 0; set < sets; set++) starts[set + 1]! += starts[set]!;
		const next = starts.slice();
		const members = new Uint32Array(count);
		for (let i = 0; i < setOf.length; i++) if (setOf[i]! >= 0) members[next[setOf[i]!]!++] = i;
		this.#sorted = new Uint32Array(2 * count);
		let end = 0;
		for (let set = 0; set < sets; set++) {
			this.#firstNodes[set] = this.#starts.length;
			end = this.#build(members.subarray(starts[set]!, starts[set + 1]!), end);
		}
		this.#firstNodes[sets] = this.#starts.length;
	}

	/** The middle one of all ends. */
	#median(intervals: Uint32Array): number {
		const size = intervals.length;
		if (size === 1) return this.#right[intervals[0]!]!;
		const points = new Int32Array(2 * size);
		for (let i = 0; i < size; i++) {
			points[2 * i] = this.#left[intervals[i]!]!;
			points[2 * i + 1] = this.#right[intervals[i]!]!;
		}
		return points.sort()[size]!;
	}

	#build(all: Uint32Array, end: number): number {
		const base = this.#starts.length;
		const [left, right] = [this.#left, this.#right];
		const waiting: { readonly node: number; readonly intervals: Uint32Array }[] = [{ node: base, intervals: all }];
		for (let frame = waiting.pop(); frame; frame = waiting.pop()) {
			const { node, intervals } = frame;
			if (intervals.length === 0) continue;
			while (this.#starts.length <= node) {
				this.#starts.push(0);
				this.#counts.push(0);
				this.#middles.push(0);
			}
			const middle = this.#median(intervals);
			const around = intervals.filter((i) => left[i]! <= middle && right[i]! >= middle);
			this.#starts[node] = end;
			this.#counts[node] = around.length;
			this.#middles[node] = middle;
			const middleEnd = end + around.length;
			this.#sorted.set(around, end);
			this.#sorted.set(around, middleEnd);
			// Which of several equal intervals comes first depends on the way of sorting.
			unstableSort(this.#sorted, end, middleEnd, (a, b) => left[a]! < left[b]!);
			end = middleEnd + around.length;
			unstableSort(this.#sorted, middleEnd, end, (a, b) => right[a]! > right[b]!);
			if (around.length === intervals.length) continue;
			const child = 2 * (node - base) + 1 + base;
			waiting.push({ node: child, intervals: intervals.filter((i) => right[i]! < middle) });
			waiting.push({ node: child + 1, intervals: intervals.filter((i) => left[i]! > middle) });
		}
		return end;
	}

	/**
	 * Of the intervals around a point the one with the least left and then the least right end, or that with the greatest ones.
	 * Gives -1 if there is none.
	 */
	find(set: number, point: number, greatest: boolean): number {
		const [left, right, sorted] = [this.#left, this.#right, this.#sorted];
		const base = this.#firstNodes[set]!;
		const nodes = this.#firstNodes[set + 1]! - base;
		let best = -1;
		for (let node = 0; node < nodes; ) {
			const count = this.#counts[base + node]!;
			if (count === 0) break;
			const middle = this.#middles[base + node]!;
			const isBefore = point < middle;
			const start = this.#starts[base + node]! + (isBefore ? 0 : count);
			for (let i = start; i < start + count; i++) {
				const interval = sorted[i]!;
				if (isBefore ? left[interval]! > point : right[interval]! < point) break;
				if (best >= 0) {
					const difference = left[interval]! - left[best]! || right[interval]! - right[best]!;
					if (greatest ? difference <= 0 : difference >= 0) continue;
				}
				best = interval;
			}
			if (point === middle) break;
			node = 2 * node + (isBefore ? 1 : 2);
		}
		return best;
	}

	/** Puts the intervals of a set in the order of its nodes into `numbers`, beginning at `at`, and returns where they end. */
	order(set: number, numbers: Uint32Array, at: number): number {
		for (let node = this.#firstNodes[set]!; node < this.#firstNodes[set + 1]!; node++) {
			const start = this.#starts[node]!;
			const count = this.#counts[node]!;
			numbers.set(this.#sorted.subarray(start, start + count), at);
			at += count;
		}
		return at;
	}

	get nodeCount(): number {
		return this.#starts.length;
	}

	/** Number of intervals in all sets. */
	get size(): number {
		return this.#sorted.length / 2;
	}
}
