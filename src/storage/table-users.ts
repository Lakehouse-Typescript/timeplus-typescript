export interface FreeOptions {
	/** Somebody who uses the table and does not count. */
	readonly except?: object | undefined;
	/** All the time in the world if it is left out. */
	readonly milliseconds?: number | undefined;
	readonly signal?: AbortSignal | undefined;
}

/** The longest time that timers can wait. */
const LONGEST_WAIT = 2 ** 31 - 1;

/** The queries that use a table. Its data have to stay as long as there are any. */
export class TableUsers {
	readonly #all = new Set<object>();
	/** Called when somebody has left. */
	readonly #waiting = new Set<() => void>();

	has(user: object): boolean {
		return this.#all.has(user);
	}

	/** Whether nobody, or nobody else, uses the table. */
	isFree(except?: object): boolean {
		return this.#all.size === (except && this.#all.has(except) ? 1 : 0);
	}

	/** Adds a user. The returned function takes it out again. */
	add(user: object): () => void {
		this.#all.add(user);
		return () => {
			if (this.#all.delete(user)) for (const look of [...this.#waiting]) look();
		};
	}

	/** Waits until nobody uses the table. Gives false if that takes too long, or if nobody wants to know any more. */
	async whenFree({ except, milliseconds, signal }: FreeOptions = {}): Promise<boolean> {
		if (this.isFree(except)) return true;
		if (signal?.aborted) return false;
		return new Promise((resolve) => {
			const end = (isFree: boolean): void => {
				clearTimeout(timer);
				this.#waiting.delete(look);
				signal?.removeEventListener("abort", stop);
				resolve(isFree);
			};
			const look = (): void => {
				if (this.isFree(except)) end(true);
			};
			const stop = (): void => end(false);
			const timer = milliseconds === undefined ? undefined : setTimeout(stop, Math.min(milliseconds, LONGEST_WAIT));
			this.#waiting.add(look);
			signal?.addEventListener("abort", stop);
		});
	}
}
