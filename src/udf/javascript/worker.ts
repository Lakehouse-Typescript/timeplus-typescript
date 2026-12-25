import type { Worker } from "node:worker_threads";
import { DbError } from "../../common/errors.ts";
import { nodeModule } from "../../common/node.ts";
import { NotReady } from "../../functions/not-ready.ts";
import type { Answer, CodeHost, CodeHostFactory, CodeHostOptions, CodeProgram } from "../code-host.ts";
import type { CodeQuestion, CodeRequest, CodeResponse, QuestionAnswer, Wire } from "../wire.ts";
import { dictionaryFunctions } from "./dictionaries.ts";
import { javascriptKernel } from "./kernel.ts";
import { textCodec } from "./text-codec.ts";
import { serveThread, type ThreadData, type ThreadRequest, type ThreadResponse } from "./thread.ts";

/** Threads of Node.js for the code of JavaScript functions. Each belongs to one query, so that it can be ended with the query. */

type Threads = typeof import("node:worker_threads");
type HeapStatistics = Pick<ReturnType<typeof import("node:v8").getHeapStatistics>, "used_heap_size" | "external_memory">;

/** Megabytes that a thread may use, unless a query allows more. */
const USUAL_LIMIT = 512;
/** Bytes that a thread takes in any case, and some more. */
const LEAST_LIMIT = 64 * 2 ** 20;
/** Milliseconds that the engine may stand still for an answer. */
const LONGEST_BLOCK = 10_000;
/** Milliseconds between looks at the memory of code that takes long. */
const WATCH = 50;

const threadText = (): string =>
	`"use strict"; const __name = (value) => value; (${serveThread})(${JSON.stringify(String(javascriptKernel))}, ${JSON.stringify(String(dictionaryFunctions))}, ${textCodec});`;

/** A thread with its channel, before it has anything to do. */
class CodeThread {
	readonly worker: Worker;
	readonly port: InstanceType<Threads["MessagePort"]>;
	readonly signal = new Int32Array(new SharedArrayBuffer(4));
	readonly questions: InstanceType<Threads["MessagePort"]>;
	readonly answered = new Int32Array(new SharedArrayBuffer(4));
	/** Megabytes. */
	readonly limit: number;

	constructor({ Worker, MessageChannel }: Threads, limit: number) {
		this.limit = limit;
		const { port1, port2 } = new MessageChannel();
		const questions = new MessageChannel();
		this.port = port1;
		this.questions = questions.port1;
		this.worker = new Worker(threadText(), {
			eval: true,
			env: {},
			execArgv: [],
			stdout: true,
			stderr: true,
			workerData: { port: port2, signal: this.signal, questions: questions.port2, answered: this.answered } satisfies ThreadData,
			transferList: [port2, questions.port2],
			resourceLimits: { maxOldGenerationSizeMb: limit },
		});
		this.worker.unref();
	}

	end(): void {
		this.port.close();
		this.questions.close();
		void this.worker.terminate();
	}
}

/** The next query does not have to wait for a thread to start. */
let spare: CodeThread | undefined;

function takeThread(threads: Threads, limit: number): CodeThread {
	if (limit > USUAL_LIMIT) return new CodeThread(threads, limit);
	const thread = spare ?? new CodeThread(threads, USUAL_LIMIT);
	spare = new CodeThread(threads, USUAL_LIMIT);
	return thread;
}

/** Copies a column out of the memory that it shares with others, and notes the copies. */
function ownCopy(column: Wire, buffers: ArrayBuffer[]): Wire {
	const copy = <Data extends { slice(): Data; readonly buffer: ArrayBufferLike }>(data: Data): Data => {
		const own = data.slice();
		buffers.push(own.buffer as ArrayBuffer);
		return own;
	};
	switch (column.kind) {
		case "number":
			return { ...column, data: copy(column.data as Uint8Array) };
		case "bool":
			return { ...column, data: copy(column.data) };
		case "date":
			return { ...column, data: copy(column.data) };
		case "text":
			return { ...column, offsets: copy(column.offsets), chars: copy(column.chars) };
		case "array":
			return { ...column, offsets: copy(column.offsets), data: ownCopy(column.data, buffers) };
		case "nullable":
			return { ...column, nulls: copy(column.nulls), data: ownCopy(column.data, buffers) };
		case "tuple":
			return { ...column, elements: column.elements.map((element) => ownCopy(element, buffers)) };
		case "none":
			return column;
	}
}

class PendingAnswer implements Answer {
	arrival: Promise<void> | undefined;
	#arrive!: () => void;
	#response: CodeResponse | undefined;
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

	settle(response: CodeResponse): void {
		this.#response = response;
		this.arrival = undefined;
		this.#arrive();
	}

	get(canRepeat = false): CodeResponse {
		if (!this.#response) this.#wait(this, canRepeat);
		return this.#response!;
	}
}

class WorkerHost implements CodeHost {
	readonly #thread: CodeThread;
	readonly #options: CodeHostOptions;
	/** Bytes that code may take while it runs. The setting itself counts between two calls. */
	readonly #limit: number;
	readonly #pending = new Map<number, PendingAnswer>();
	#programs = 0;
	#requests = 0;
	#failure: DbError | undefined;
	#watch: ReturnType<typeof setInterval> | undefined;

	constructor(threads: Threads, options: CodeHostOptions) {
		this.#options = options;
		this.#limit = Math.max(options.maxMemory * 1.5, LEAST_LIMIT);
		this.#thread = takeThread(threads, Math.ceil(this.#limit / 2 ** 20));
		const { worker, port, questions } = this.#thread;
		port.on("message", (message: ThreadResponse) => this.#take(message));
		port.unref();
		questions.on("message", (question: CodeQuestion) => void this.#answer(question));
		questions.unref();
		worker.on("error", (error: Error & { code?: string }) => {
			const isMemory = error.code === "ERR_WORKER_OUT_OF_MEMORY";
			this.#fail(isMemory ? this.#outOfMemory() : new DbError("UDF_INTERNAL_ERROR", `JavaScript has failed: ${error.message}`));
		});
	}

	#outOfMemory(): DbError {
		const message = `The JavaScript code takes too much memory, javascript_max_memory_bytes=${this.#options.maxMemory}`;
		return new DbError("UDF_MEMORY_THRESHOLD_EXCEEDED", message);
	}

	#take([id, response]: ThreadResponse): void {
		const answer = this.#pending.get(id);
		if (!answer) return;
		this.#pending.delete(id);
		if (this.#pending.size === 0) this.#rest();
		answer.settle(response);
	}

	/** Answers a question of the code, which stands still until then. */
	async #answer(question: CodeQuestion): Promise<void> {
		this.#reply((await this.#options.answer?.(question)) ?? { kind: "problem", text: "Failed to load dictionary" });
	}

	#reply(answer: QuestionAnswer): void {
		if (this.#failure) return;
		const { questions, answered } = this.#thread;
		questions.postMessage(answer);
		Atomics.add(answered, 0, 1);
		Atomics.notify(answered, 0);
	}

	/** Nothing is expected from the thread now. */
	#rest(): void {
		this.#thread.port.unref();
		clearInterval(this.#watch);
		this.#watch = undefined;
	}

	/** Ends the thread. All that is asked of it now or later fails. */
	#fail(error: DbError): void {
		if (this.#failure) return;
		this.#failure = error;
		this.#rest();
		this.#thread.end();
		const waiting = [...this.#pending.values()];
		this.#pending.clear();
		for (const answer of waiting) answer.settle(this.#failed);
	}

	get #failed(): CodeResponse {
		const { codeName, message } = this.#failure!;
		return { error: { code: codeName, message } };
	}

	/** The limit of the thread does not count buffers, and has no effect in a process that was started with `--max-old-space-size`. */
	async #checkMemory(): Promise<void> {
		const worker = this.#thread.worker as Worker & { getHeapStatistics?(): Promise<HeapStatistics> };
		const memory = await worker.getHeapStatistics?.().catch(() => undefined);
		if (memory && memory.used_heap_size + memory.external_memory > this.#limit) this.#fail(this.#outOfMemory());
	}

	/** Stops the thread of the engine until an answer has come. */
	#block(answer: PendingAnswer, canRepeat: boolean): void {
		const { receiveMessageOnPort } = nodeModule("node:worker_threads")!;
		const { port, signal, questions } = this.#thread;
		const end = performance.now() + LONGEST_BLOCK;
		while (!answer.isThere) {
			const seen = Atomics.load(signal, 0);
			const received = receiveMessageOnPort(port) as { message: ThreadResponse } | undefined;
			if (received) {
				this.#take(received.message);
				continue;
			}
			const asked = receiveMessageOnPort(questions) as { message: CodeQuestion } | undefined;
			if (asked && canRepeat) {
				void this.#answer(asked.message);
				throw new NotReady("What a function has asked", answer.arrival!);
			}
			if (asked) this.#reply({ kind: "problem", text: "Dictionaries can only be used where the function gets rows, in this query" });
			const left = end - performance.now();
			if (left <= 0)
				this.#fail(new DbError("TIMEOUT_EXCEEDED", `JavaScript code has not come to an end in ${LONGEST_BLOCK / 1000} seconds`));
			else Atomics.wait(signal, 0, seen, left);
		}
	}

	#send(program: number, request: CodeRequest): Answer {
		if (this.#failure) return { get: () => this.#failed };
		const buffers: ArrayBuffer[] = [];
		let own = request;
		if ("args" in request) own = { ...request, args: request.args.map((column) => ownCopy(column, buffers)) };
		else if ("data" in request) own = { ...request, data: ownCopy(request.data, buffers) };
		const id = this.#requests++;
		const answer = new PendingAnswer((one, canRepeat) => this.#block(one, canRepeat));
		this.#pending.set(id, answer);
		if (this.#pending.size === 1) {
			this.#thread.port.ref();
			this.#watch ??= setInterval(() => void this.#checkMemory(), WATCH);
			(this.#watch as { unref?(): void }).unref?.();
		}
		this.#thread.port.postMessage([id, program, own, this.#options.maxMemory] satisfies ThreadRequest, buffers);
		return answer;
	}

	open(): CodeProgram {
		const program = this.#programs++;
		return {
			send: (request) => this.#send(program, request),
			close: () => {
				if (!this.#failure) this.#thread.port.postMessage([-1, program, undefined, 0] satisfies ThreadRequest);
			},
		};
	}

	close(reason?: unknown): void {
		this.#fail(reason instanceof DbError ? reason : new DbError("QUERY_WAS_CANCELLED", "Query was cancelled"));
	}
}

/** Undefined where there are no such threads. */
export function workerHosts(): CodeHostFactory | undefined {
	const threads = nodeModule("node:worker_threads");
	return threads && ((options) => new WorkerHost(threads, options));
}
