import { isatty } from "node:tty";

/** What comes in from outside. It is only touched when somebody asks for it, and read once. */
export class StandardInput implements AsyncIterable<Uint8Array> {
	readonly isTerminal: boolean;
	readonly #source: AsyncIterable<Uint8Array> | undefined;
	#chunks: AsyncIterator<Uint8Array> | undefined;
	#ahead: Uint8Array | undefined;

	/** `source` stands in for the real one. */
	constructor(source?: AsyncIterable<Uint8Array>) {
		this.#source = source;
		this.isTerminal = !source && isatty(0);
	}

	async #next(): Promise<Uint8Array | undefined> {
		this.#chunks ??= (this.#source ?? (process.stdin as AsyncIterable<Uint8Array>))[Symbol.asyncIterator]();
		try {
			for (;;) {
				const { value, done } = await this.#chunks.next();
				if (done) return undefined;
				if (value.length > 0) return value;
			}
		} catch {
			// A closed input is an empty one.
			return undefined;
		}
	}

	/** Waits for the first byte or the end. */
	async isAtEnd(): Promise<boolean> {
		this.#ahead ??= await this.#next();
		return this.#ahead === undefined;
	}

	async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array, void> {
		while (!(await this.isAtEnd())) {
			const chunk = this.#ahead!;
			this.#ahead = undefined;
			yield chunk;
		}
	}
}
