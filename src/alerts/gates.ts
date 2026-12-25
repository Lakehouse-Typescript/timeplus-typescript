import { Squasher } from "../interpreter/table-writer.ts";
import type { Chunk } from "../processors/chunk.ts";

/** What stands between the query of an alert and its function. Times are in milliseconds. */

/** `BATCH … EVENTS WITH TIMEOUT …`: holds rows back until there are enough, or until some time has gone by. */
export class Batches {
	readonly #timeout: number;
	readonly #squasher: Squasher;
	/** When rows were let through for the last time. */
	#since: number;

	constructor(size: number, timeout: number, now: number) {
		this.#timeout = timeout;
		this.#squasher = new Squasher(size, 0);
		this.#since = now;
	}

	/** Takes rows, or notices without any that time goes on. Gives those that are to go on now. */
	pass(chunk: Chunk | undefined, now: number): Chunk | undefined {
		let ready = chunk && this.#squasher.add(chunk);
		if (!ready) {
			if (now - this.#since < this.#timeout) return undefined;
			ready = this.#squasher.take();
		}
		this.#since = now;
		return ready;
	}

	/** Gives what is left when the query has ended. */
	rest(): Chunk | undefined {
		return this.#squasher.take();
	}
}

/** `LIMIT … ALERTS PER …`: counts how often the function is called, and says when that is enough for now. */
export class Throttle {
	readonly #most: number;
	readonly #interval: number;
	#count = 0;
	#since: number;

	constructor(most: number, interval: number, now: number) {
		this.#most = most;
		this.#interval = interval;
		this.#since = now;
	}

	mayPass(now: number): boolean {
		if (this.#count >= this.#most) {
			if (now - this.#since < this.#interval) return false;
			this.#count = 0;
			this.#since = now;
		}
		this.#count++;
		return true;
	}
}
