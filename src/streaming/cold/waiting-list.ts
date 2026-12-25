/** Marks places of the list that nobody waits at any more. */
const DONE = -Infinity;

/** Sessions that wait to be closed by the timeout, the oldest first. Each has a number, by which its place in the list is found. */
export class WaitingList {
	/** The group of a session in memory, or -1 minus the address of one that is not, or {@link DONE}. */
	#places = new Float64Array(16);
	/** When it began to wait, in milliseconds. */
	#since = new Float64Array(16);
	/** The number of the first one. */
	first = 0;
	/** Where it is in the arrays, and where the last one ends. */
	#start = 0;
	#end = 0;

	/** Adds a session. Returns its number. */
	add(place: number, since: number): number {
		if (this.#end === this.#places.length) this.#makeRoom();
		this.#places[this.#end] = place;
		this.#since[this.#end] = since;
		return this.first + this.#end++ - this.#start;
	}

	/** Puts a session of a checkpoint back, whose {@link first} must be set. They come in any order. */
	restore(number: number, place: number, since: number): void {
		while (number >= this.first + this.#end - this.#start) this.add(DONE, 0);
		const at = number - this.first + this.#start;
		this.#places[at] = place;
		this.#since[at] = since;
	}

	#makeRoom(): void {
		const size = this.#end - this.#start;
		const length = 2 * size > this.#places.length ? 2 * this.#places.length : this.#places.length;
		const [places, since] = [new Float64Array(length), new Float64Array(length)];
		places.set(this.#places.subarray(this.#start, this.#end));
		since.set(this.#since.subarray(this.#start, this.#end));
		[this.#places, this.#since, this.#start, this.#end] = [places, since, 0, size];
	}

	/** Says where the session with a number is now. */
	move(number: number, place: number): void {
		const at = number - this.first + this.#start;
		if (at >= this.#start && at < this.#end) this.#places[at] = place;
	}

	since(number: number): number {
		return this.#since[number - this.first + this.#start]!;
	}

	/** The session does not wait any more. */
	remove(number: number): void {
		this.move(number, DONE);
	}

	/** Takes out all that have waited since some time or longer. `skips` tells which of them are not wanted. */
	takeOld(since: number, skips: (place: number) => boolean): { places: number[]; since: number[] } {
		const old = { places: [] as number[], since: [] as number[] };
		for (; this.#start < this.#end; this.#start++, this.first++) {
			const place = this.#places[this.#start]!;
			if (place === DONE) continue;
			if (this.#since[this.#start]! >= since) break;
			if (skips(place)) continue;
			old.places.push(place);
			old.since.push(this.#since[this.#start]!);
		}
		return old;
	}

	/**
	 * Takes out the first ones as long as `isDropped` holds for them. Those that began to wait at the same time stand in the order that
	 * `sort` gives.
	 */
	dropFirst(isDropped: (place: number) => boolean, sort: (places: number[]) => number[]): void {
		while (this.#start < this.#end) {
			if (this.#places[this.#start] === DONE) {
				this.#start++;
				this.first++;
				continue;
			}
			const since = this.#since[this.#start]!;
			/** Where those with the same time are. */
			const run = new Map<number, number>();
			for (let at = this.#start; at < this.#end; at++) {
				const place = this.#places[at]!;
				if (place === DONE) continue;
				if (this.#since[at] !== since) break;
				run.set(place, at);
			}
			const places = [...run.keys()];
			if (!places.some(isDropped)) return;
			for (const place of sort(places)) {
				if (!isDropped(place)) return;
				this.#places[run.get(place)!] = DONE;
			}
		}
	}
}
