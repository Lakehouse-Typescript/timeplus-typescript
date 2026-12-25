/** Numbers in the order in which they were used, as a chain through arrays. */
export class Recency {
	/** By number plus one the number after it, plus one; the ends of the chain are at 0. -1 for numbers that are not in it. */
	#next = Int32Array.of(0);
	#previous = Int32Array.of(0);
	size = 0;

	has(number: number): boolean {
		return number + 1 < this.#next.length && this.#next[number + 1] !== -1;
	}

	/** Makes room for the numbers below `count`. */
	reserve(count: number): void {
		const { length } = this.#next;
		if (count < length) return;
		const size = Math.max(count + 1, 2 * length);
		const next = new Int32Array(size).fill(-1, length);
		next.set(this.#next);
		const previous = new Int32Array(size);
		previous.set(this.#previous);
		[this.#next, this.#previous] = [next, previous];
	}

	/** Notes that a number was used just now, for which there must be room. */
	touch(number: number): void {
		const [next, previous] = [this.#next, this.#previous];
		const place = number + 1;
		const last = previous[0]!;
		if (last === place) return;
		const after = next[place]!;
		if (after === -1) this.size++;
		else {
			const before = previous[place]!;
			next[before] = after;
			previous[after] = before;
		}
		next[last] = place;
		previous[place] = last;
		next[place] = 0;
		previous[0] = place;
	}

	remove(number: number): void {
		if (!this.has(number)) return;
		const [next, previous] = [this.#next, this.#previous];
		const [before, after] = [previous[number + 1]!, next[number + 1]!];
		next[before] = after;
		previous[after] = before;
		next[number + 1] = -1;
		this.size--;
	}

	/** Takes out the numbers that were not used for the longest time, the oldest first. */
	takeOldest(count: number): Uint32Array {
		const [next, previous] = [this.#next, this.#previous];
		const numbers = new Uint32Array(count);
		let place = next[0]!;
		for (let i = 0; i < count; i++) {
			numbers[i] = place - 1;
			const after = next[place]!;
			next[place] = -1;
			place = after;
		}
		next[0] = place;
		previous[place] = 0;
		this.size -= count;
		return numbers;
	}

	/** All numbers, the oldest first. */
	inOrder(): Uint32Array {
		const numbers = new Uint32Array(this.size);
		for (let i = 0, place = this.#next[0]!; place !== 0; place = this.#next[place]!) numbers[i++] = place - 1;
		return numbers;
	}
}
