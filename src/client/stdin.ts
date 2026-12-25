import { readSync } from "node:fs";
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

	/** Whether the next character that is no space is a `y`. The rest of the line is left if the input is not a terminal. */
	async readsYes(): Promise<boolean> {
		if (this.isTerminal) {
			const line = Buffer.alloc(1024);
			return /^\s*y/i.test(line.toString("latin1", 0, readSync(0, line)));
		}
		while (!(await this.isAtEnd())) {
			const start = this.#ahead!.findIndex((byte) => byte > 32);
			const byte = this.#ahead![start];
			this.#ahead = start < 0 || start + 1 === this.#ahead!.length ? undefined : this.#ahead!.subarray(start + 1);
			if (byte !== undefined) return byte === 0x79 || byte === 0x59;
		}
		return false;
	}

	async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array, void> {
		while (!(await this.isAtEnd())) {
			const chunk = this.#ahead!;
			this.#ahead = undefined;
			yield chunk;
		}
	}
}
