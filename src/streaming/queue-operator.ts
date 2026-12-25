import type { Header } from "../common/block.ts";
import { whenReady } from "../functions/not-ready.ts";
import type { Chunk } from "../processors/chunk.ts";
import { type Next, Operator } from "../processors/operator.ts";

/** An operator that makes any number of chunks out of each chunk. */
export abstract class QueueOperator extends Operator {
	readonly input: Operator;
	#ready: Chunk[] = [];
	/** Number of chunks of `#ready` that were given away. */
	#given = 0;
	#ended = false;

	constructor(header: Header, input: Operator) {
		super(header, [input]);
		this.input = input;
	}

	/**
	 * Takes the next chunk of the input and calls {@link push} for each chunk that comes out of it. It gets the same chunk again if it
	 * throws `NotReady`. With a promise it gets no other chunk until that is kept.
	 */
	protected abstract take(chunk: Chunk): void | Promise<void>;

	/** Called at the end of the input. */
	protected finish(): void {}

	protected push(chunk: Chunk): void {
		this.#ready.push(chunk);
	}

	/** Leaves the rest of the input unread. */
	protected stop(): void {
		this.#ended = true;
	}

	#shift(): Chunk | undefined {
		if (this.#given < this.#ready.length) return this.#ready[this.#given++];
		if (this.#given > 0) {
			this.#ready = [];
			this.#given = 0;
		}
		return undefined;
	}

	#receive(chunk: Chunk | undefined): void | Promise<void> {
		if (chunk) return whenReady(() => this.take(chunk));
		this.#ended = true;
		this.finish();
	}

	next(): Next {
		for (;;) {
			const ready = this.#shift();
			if (ready || this.#ended) return ready;
			if (this.pace?.due()) return this.#later(this.#rested());
			const chunk = this.input.next();
			if (chunk instanceof Promise) return this.#later(chunk);
			const received = this.#receive(chunk);
			if (received) return this.#received(received);
		}
	}

	async #received(received: Promise<void>): Promise<Chunk | undefined> {
		await received;
		return this.next();
	}

	async #rested(): Promise<Chunk | undefined> {
		await this.pace!.rest();
		return this.input.next();
	}

	async #later(first: Promise<Chunk | undefined>): Promise<Chunk | undefined> {
		let chunk = await first;
		for (;;) {
			const received = this.#receive(chunk);
			if (received) await received;
			const ready = this.#shift();
			if (ready || this.#ended) return ready;
			chunk = await (this.pace?.due() ? this.#rested() : this.input.next());
		}
	}
}
