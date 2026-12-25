import { DbError } from "../common/errors.ts";
import { pause, withinTime } from "../common/time-limit.ts";
import type { Dictionary } from "./dictionary.ts";

export interface UpdateLimits {
	/** Updates that run at the same time. */
	readonly running: number;
	/** Updates that can wait for their turn. */
	readonly waiting: number;
	/** Milliseconds until there must be a place for one more. */
	readonly pushTime: number;
	/** Milliseconds that a query waits. */
	readonly answerTime: number;
}

/** Updates of a dictionary, not too many of them at the same time. */
export class UpdateQueue {
	readonly #dictionary: Pick<Dictionary, "fullName">;
	readonly #limits: UpdateLimits;
	#running = 0;
	readonly #waiting: (() => void)[] = [];

	constructor(dictionary: Pick<Dictionary, "fullName">, limits: UpdateLimits) {
		this.#dictionary = dictionary;
		this.#limits = limits;
	}

	/** Waits until one more may run. */
	async #enter(): Promise<void> {
		const { running, waiting, pushTime } = this.#limits;
		if (this.#running < running) {
			this.#running++;
			return;
		}
		if (this.#waiting.length >= waiting) await pause(pushTime);
		if (this.#waiting.length >= waiting) {
			throw new DbError(
				"CACHE_DICTIONARY_UPDATE_FAIL",
				`Cannot push to internal update queue in dictionary ${this.#dictionary.fullName}. ` +
					`Timelimit of ${pushTime} ms. exceeded. Current queue size is ${this.#waiting.length}`,
			);
		}
		await new Promise<void>((resolve) => this.#waiting.push(resolve));
	}

	/** Runs an update when it is its turn. */
	async run<Result>(update: () => Promise<Result>): Promise<Result> {
		await this.#enter();
		try {
			return await update();
		} finally {
			const next = this.#waiting.shift();
			if (next) next();
			else this.#running--;
		}
	}

	/** Waits for an update, as long as a query may do that. */
	answer<Result>(update: Promise<Result>): Promise<Result> {
		const { answerTime } = this.#limits;
		const message = `Dictionary ${this.#dictionary.fullName} source seems unavailable, because ${answerTime} ms timeout exceeded.`;
		return withinTime(update, answerTime, () => new DbError("TIMEOUT_EXCEEDED", message));
	}
}
