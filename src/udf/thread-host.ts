import type { MessagePort } from "node:worker_threads";
import { DbError } from "../common/errors.ts";
import { nodeModule } from "../common/node.ts";
import { NotReady } from "../functions/not-ready.ts";
import type { Answer, AnyRequest, AnyResponse, CodeHost, CodeProgram } from "./code-host.ts";

class PendingAnswer implements Answer {
	arrival: Promise<void> | undefined;
	#arrive!: () => void;
	#response: AnyResponse | undefined;
	readonly #wait: (answer: PendingAnswer, canRepeat: boolean) => void;

	constructor(wait: (answer: PendingAnswer, canRepeat: boolean) => void) {
		this.#wait = wait;
		this.arrival = new Promise((resolve) => {
			this.#arrive = resolve;
		});
	}

	get isThere(): boolean {
		return this.#response !== undefined;
	}

	settle(response: AnyResponse): void {
		this.#response = response;
		this.arrival = undefined;
		this.#arrive();
	}

	get(canRepeat = false): AnyResponse {
		if (!this.#response) this.#wait(this, canRepeat);
		return this.#response!;
	}
}

/** The way to a thread of Node.js. */
export interface Channel {
	readonly port: MessagePort;
	/** Its first number counts what the thread has sent. */
	readonly signal: Int32Array;
}

/**
 * Runs code by way of another thread, which answers one request after the other. The thread of the engine can stand still until an answer
 * has come, which is needed where a query cannot wait in another way.
 */
export abstract class ThreadHost<Message> implements CodeHost {
	readonly #channel: Channel;
	/** For messages. */
	readonly #language: string;
	/** Milliseconds that the engine may stand still for an answer. */
	readonly #longestBlock: number;
	/** Programs can take the states of each other. */
	protected readonly sharesStates: boolean = false;
	/** The oldest one first. */
	readonly #pending: PendingAnswer[] = [];
	#programs = 0;
	#failure: DbError | undefined;

	constructor(channel: Channel, language: string, longestBlock: number) {
		this.#channel = channel;
		this.#language = language;
		this.#longestBlock = longestBlock;
		channel.port.on("message", this.#receive);
		channel.port.unref();
	}

	readonly #receive = (message: Message): void => {
		const response = this.responseIn(message);
		if (!response || this.#failure) return;
		const answer = this.#pending.shift();
		if (this.#pending.length === 0) this.#rest();
		answer?.settle(response);
	};

	/** What a message says; undefined if it is no answer. */
	protected abstract responseIn(message: Message): AnyResponse | undefined;
	protected abstract pass(program: number, request: AnyRequest): void;
	/** Ends the thread and what runs in it. */
	protected abstract end(): void;
	/** Something is expected from now on, or nothing any more. */
	protected onWork(_isWorking: boolean): void {}
	/** Looks for something else to do while the engine stands still. Tells whether there was anything. */
	protected serve(_canRepeat: boolean): boolean {
		return false;
	}

	protected get hasFailed(): boolean {
		return this.#failure !== undefined;
	}

	protected get isBusy(): boolean {
		return this.#pending.length > 0;
	}

	#rest(): void {
		this.#channel.port.unref();
		this.onWork(false);
	}

	/** Takes no more messages, so that somebody else can use the thread. */
	protected leave(error: DbError): void {
		this.#failure = error;
		this.#channel.port.off("message", this.#receive);
		this.#channel.port.unref();
	}

	/** Ends the thread. All that is asked of it now or later fails. */
	protected fail(error: DbError): void {
		if (this.#failure) return;
		this.#failure = error;
		this.#rest();
		this.end();
		for (const answer of this.#pending.splice(0)) answer.settle(this.#failed);
	}

	get #failed(): AnyResponse {
		const { codeName, message } = this.#failure!;
		return { error: { code: codeName, message } };
	}

	/** Stops the thread of the engine until an answer has come. */
	#block(answer: PendingAnswer, canRepeat: boolean): void {
		const { receiveMessageOnPort } = nodeModule("node:worker_threads")!;
		const { port, signal } = this.#channel;
		const end = performance.now() + this.#longestBlock;
		while (!answer.isThere) {
			const seen = Atomics.load(signal, 0);
			const received = receiveMessageOnPort(port) as { message: Message } | undefined;
			if (received) {
				this.#receive(received.message);
				continue;
			}
			if (this.serve(canRepeat)) {
				if (canRepeat) throw new NotReady("What a function has asked", answer.arrival!);
				continue;
			}
			const left = end - performance.now();
			if (left > 0) Atomics.wait(signal, 0, seen, left);
			else {
				const message = `${this.#language} code has not come to an end in ${this.#longestBlock / 1000} seconds`;
				this.fail(new DbError("TIMEOUT_EXCEEDED", message));
			}
		}
	}

	open(): CodeProgram {
		const program = this.#programs++;
		return {
			...(this.sharesStates && { place: { host: this, program } }),
			send: (request) => {
				if (this.#failure) return { get: () => this.#failed };
				const answer = new PendingAnswer((one, canRepeat) => this.#block(one, canRepeat));
				this.#pending.push(answer);
				if (this.#pending.length === 1) {
					this.#channel.port.ref();
					this.onWork(true);
				}
				this.pass(program, request);
				return answer;
			},
		};
	}

	close(reason?: unknown): void {
		this.fail(reason instanceof DbError ? reason : new DbError("QUERY_WAS_CANCELLED", "Query was cancelled"));
	}
}
