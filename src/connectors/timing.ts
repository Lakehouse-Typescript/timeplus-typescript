/** Waiting, and trying again. */

export const sleep = (milliseconds: number): Promise<void> => new Promise((done) => setTimeout(done, milliseconds));

/** Waits longer after each failure, up to a limit. */
export class Backoff {
	readonly #least: number;
	readonly #most: number;
	#failures = 0;

	constructor(least: number, most: number) {
		this.#least = least;
		this.#most = most;
	}

	/** Milliseconds until the next try. Not all clients come back at the same time. */
	next(): number {
		const wait = Math.min(this.#least * 2 ** this.#failures, this.#most);
		this.#failures = Math.min(this.#failures + 1, 30);
		return wait * (0.8 + Math.random() * 0.4);
	}

	reset(): void {
		this.#failures = 0;
	}
}

/** Fails if it takes too long; what is underway goes on. */
export function within<Value>(work: Promise<Value>, timeout: number, error: () => Error): Promise<Value> {
	return new Promise((done, failed) => {
		const timer = setTimeout(() => failed(error()), timeout);
		work.then(done, failed).finally(() => clearTimeout(timer));
	});
}
