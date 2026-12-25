/** Tells if the current row of one input has to come after the current row of another one. */
export type Greater<C> = (a: C, b: C) => boolean;

/**
 * Inputs of a merge, the one with the least row first. It is a heap with the same moves as that of Proton: where a comparison leaves the
 * order of equal rows open, their order comes from these moves.
 */
export class MergeQueue<C> {
	readonly #items: C[];
	readonly #greater: Greater<C>;
	/** Which of the two items below the top is less, if that is known: 1 or 2. */
	#next = 0;

	constructor(items: Iterable<C>, greater: Greater<C>) {
		this.#items = [...items];
		this.#greater = greater;
		const count = this.#items.length;
		for (let start = Math.floor((count - 2) / 2); start >= 0; start--) this.#siftDown(start);
	}

	get size(): number {
		return this.#items.length;
	}

	/** The input with the least row. */
	get top(): C {
		return this.#items[0]!;
	}

	/** The input that comes next, if there are at least two. */
	get second(): C {
		return this.#items[this.#child()]!;
	}

	/** The lesser one of the item at `child` and its neighbor to the right. */
	#lesser(child: number): number {
		const items = this.#items;
		return child + 1 < items.length && this.#greater(items[child]!, items[child + 1]!) ? child + 1 : child;
	}

	#child(): number {
		if (this.#next === 0) this.#next = this.#lesser(1);
		return this.#next;
	}

	#siftDown(start: number): void {
		const items = this.#items;
		const top = items[start]!;
		let hole = start;
		let child = this.#lesser(2 * start + 1);
		if (child >= items.length || this.#greater(items[child]!, top)) return;
		do {
			items[hole] = items[child]!;
			hole = child;
			child = 2 * child + 1;
			if (child >= items.length) break;
			child = this.#lesser(child);
		} while (!this.#greater(items[child]!, top));
		items[hole] = top;
	}

	/** To be called when the top has gone on to its next row. */
	update(): void {
		const items = this.#items;
		if (items.length < 2) return;
		let child = this.#child();
		const top = items[0]!;
		if (this.#greater(items[child]!, top)) return;
		this.#next = 0;
		let hole = 0;
		do {
			items[hole] = items[child]!;
			hole = child;
			child = 2 * child + 1;
			if (child >= items.length) break;
			child = this.#lesser(child);
		} while (!this.#greater(items[child]!, top));
		items[hole] = top;
	}

	/** Takes the top out, which has no more rows. */
	remove(): void {
		const items = this.#items;
		this.#next = 0;
		const last = items.length - 1;
		if (last < 1) {
			items.pop();
			return;
		}
		let hole = 0;
		do {
			const child = this.#lesser(2 * hole + 1);
			items[hole] = items[child]!;
			hole = child;
		} while (hole <= Math.floor((last - 1) / 2));
		const moved = items.pop()!;
		if (hole === last) return;
		items[hole] = moved;
		this.#siftUp(hole);
	}

	push(item: C): void {
		this.#next = 0;
		this.#items.push(item);
		this.#siftUp(this.#items.length - 1);
	}

	#siftUp(from: number): void {
		const items = this.#items;
		const item = items[from]!;
		let hole = from;
		while (hole > 0) {
			const parent = (hole - 1) >> 1;
			if (!this.#greater(items[parent]!, item)) break;
			items[hole] = items[parent]!;
			hole = parent;
		}
		items[hole] = item;
	}
}
