import type { EventCounters, ProfileEvent } from "./counters.ts";
import { DbError } from "./errors.ts";

export interface ThrottlerOptions {
	/** Units per second; 0 means that there is no limit. */
	readonly speed: number;
	/** Units that may come at once after a rest; those of one second if it is left out. */
	readonly burst?: number;
	/** Units altogether, and the text of the error if there are more. */
	readonly most?: number;
	readonly message?: string;
	/** A slower one behind it, which others may share. */
	readonly parent?: Throttler | undefined;
	/** Names of events that say how much went through, and how long it took to wait. */
	readonly events?: { readonly amount: ProfileEvent; readonly wait: ProfileEvent };
}

/** Slows down whoever moves bytes or sends requests: there is a bucket of tokens that fills up again with time. */
export class Throttler {
	readonly #options: ThrottlerOptions;
	readonly #burst: number;
	#tokens: number;
	#last: number | undefined;
	#count = 0;

	constructor(options: ThrottlerOptions) {
		this.#options = options;
		this.#burst = options.burst || options.speed;
		this.#tokens = this.#burst;
	}

	/** Takes tokens. Gives how many milliseconds to wait before going on. */
	take(amount: number, counters?: EventCounters): number {
		const { speed, most = 0, message = "", parent, events } = this.#options;
		if (speed > 0) {
			const now = performance.now();
			const filled = this.#last === undefined ? 0 : ((now - this.#last) / 1000) * speed;
			this.#last = now;
			this.#tokens = Math.min(this.#tokens + filled - amount, this.#burst);
		}
		this.#count += amount;
		if (events) counters?.add(events.amount, amount);
		if (most > 0 && this.#count > most) throw new DbError("LIMIT_EXCEEDED", `${message} Maximum: ${most}`);
		const wait = speed > 0 && this.#tokens < 0 ? (-this.#tokens / speed) * 1000 : 0;
		if (wait > 0) {
			counters?.add("ThrottlerSleepMicroseconds", Math.round(wait * 1000));
			if (events) counters?.add(events.wait, Math.round(wait * 1000));
		}
		return Math.max(wait, parent?.take(amount, counters) ?? 0);
	}

	/** Takes tokens, and waits as long as it has to. */
	async pass(amount: number, counters?: EventCounters, signal?: AbortSignal): Promise<void> {
		const wait = this.take(amount, counters);
		if (wait > 0) await sleep(wait, signal);
	}
}

/** Waits, but not longer than until the signal comes. */
function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve();
		const end = (): void => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", end);
			resolve();
		};
		const timer = setTimeout(end, Math.min(milliseconds, 2 ** 31 - 1));
		signal?.addEventListener("abort", end);
	});
}
