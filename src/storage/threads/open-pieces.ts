/** The pieces of a query that nobody has begun. Whoever is free takes the next one, so nobody waits while there are some. */
export class OpenPieces {
	readonly #count: number;
	/** In memory that all threads share: the number of the next piece, and 1 if only the thread of the query takes more. */
	readonly shared: Int32Array<SharedArrayBuffer>;

	constructor(count: number, shared = new Int32Array(new SharedArrayBuffer(8))) {
		this.#count = count;
		this.shared = shared;
	}

	/** The number of a piece that is for the caller alone, if there is one left. */
	take(): number | undefined {
		const number = Atomics.add(this.shared, 0, 1);
		return number < this.#count ? number : undefined;
	}

	/** How many pieces nobody has begun. */
	get left(): number {
		return Math.max(0, this.#count - Atomics.load(this.shared, 0));
	}

	/** Whether threads may take pieces. */
	get areShared(): boolean {
		return Atomics.load(this.shared, 1) === 0;
	}

	/** Other threads cannot do this query, or not well. */
	keep(): void {
		Atomics.store(this.shared, 1, 1);
	}
}
