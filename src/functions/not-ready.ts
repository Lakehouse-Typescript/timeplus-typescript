/**
 * Thrown by a function that has to wait for something before it can give its result, such as rows of a dictionary. Whoever called it
 * waits for {@link ready} and calls it again. That is not an error, and nobody gets to see it.
 */
export class NotReady extends Error {
	/** How many there have been. If it changes between two calls of a function, the second one starts anew. */
	static count = 0;
	/** Never fails: what went wrong shows when the function is called again. */
	readonly ready: Promise<unknown>;
	readonly #release: (() => void) | undefined;

	/** `release` forgets what was fetched for the call. */
	constructor(what: string, ready: Promise<unknown>, release?: () => void) {
		super(`${what} is not there yet`);
		NotReady.count++;
		this.ready = ready;
		this.#release = release;
	}

	/** To be called once the function has come through. */
	release(): void {
		this.#release?.();
	}
}

let repeatable = 0;

/** Runs something that changes nothing if it is run again. Aggregate functions of users may throw `NotReady` in there, and only there. */
export function repeating<T>(run: () => T): T {
	repeatable++;
	try {
		return run();
	} finally {
		repeatable--;
	}
}

/** Whether what runs now can be run again, see {@link repeating}. */
export const canRepeat = (): boolean => repeatable > 0;

async function runAgain<T>(run: () => T, first: NotReady): Promise<Awaited<T>> {
	const signals = [first];
	try {
		for (;;) {
			await signals[signals.length - 1]!.ready;
			try {
				return await run();
			} catch (error) {
				if (!(error instanceof NotReady)) throw error;
				signals.push(error);
			}
		}
	} finally {
		for (const signal of signals) signal.release();
	}
}

/** Runs something that has functions in it, again and again as long as one of them has to wait. Gives a promise only in that case. */
export function whenReady<T>(run: () => T): T | Promise<Awaited<T>> {
	try {
		return run();
	} catch (error) {
		if (error instanceof NotReady) return runAgain(run, error);
		throw error;
	}
}

/** Does something with each of some items. If several have to wait, they wait at the same time. */
export function allReady<Item, Result>(items: readonly Item[], run: (item: Item) => Result): Result[] {
	const waiting: NotReady[] = [];
	const results: Result[] = [];
	for (const item of items) {
		try {
			results.push(run(item));
		} catch (error) {
			if (!(error instanceof NotReady)) throw error;
			waiting.push(error);
		}
	}
	const [first] = waiting;
	if (!first) return results;
	if (waiting.length === 1) throw first;
	const release = (): void => {
		for (const one of waiting) one.release();
	};
	throw new NotReady(first.message, Promise.all(waiting.map(({ ready }) => ready)), release);
}

/** The same for work that waits for other things too. What was fetched for constants stays for the rest of the query. */
export async function untilReady<T>(run: () => Promise<T>): Promise<T> {
	for (;;) {
		try {
			return await run();
		} catch (error) {
			if (!(error instanceof NotReady)) throw error;
			await error.ready;
		}
	}
}
