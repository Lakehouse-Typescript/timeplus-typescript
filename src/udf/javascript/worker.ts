import type { Worker } from "node:worker_threads";
import { DbError } from "../../common/errors.ts";
import { nodeModule } from "../../common/node.ts";
import type { AnyRequest, CodeHostFactory, CodeHostOptions } from "../code-host.ts";
import { type Channel, ThreadHost } from "../thread-host.ts";
import type { CodeQuestion, CodeRequest, CodeResponse, QuestionAnswer, Wire } from "../wire.ts";
import { dictionaryFunctions } from "./dictionaries.ts";
import { javascriptKernel } from "./kernel.ts";
import { textCodec } from "./text-codec.ts";
import { serveThread, type ThreadData, type ThreadRequest } from "./thread.ts";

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
class CodeThread implements Channel {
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

class WorkerHost extends ThreadHost<CodeResponse> {
	readonly #thread: CodeThread;
	readonly #options: CodeHostOptions;
	/** Bytes that code may take while it runs. The setting itself counts between two calls. */
	readonly #limit: number;
	#watch: ReturnType<typeof setInterval> | undefined;

	constructor(threads: Threads, options: CodeHostOptions) {
		const limit = Math.max(options.maxMemory * 1.5, LEAST_LIMIT);
		const thread = takeThread(threads, Math.ceil(limit / 2 ** 20));
		super(thread, "JavaScript", LONGEST_BLOCK, options);
		this.#options = options;
		this.#limit = limit;
		this.#thread = thread;
		const { worker, questions } = thread;
		questions.on("message", (question: CodeQuestion) => void this.#answer(question));
		questions.unref();
		worker.on("error", (error: Error & { code?: string }) => {
			const isMemory = error.code === "ERR_WORKER_OUT_OF_MEMORY";
			this.fail(isMemory ? this.#outOfMemory() : new DbError("UDF_INTERNAL_ERROR", `JavaScript has failed: ${error.message}`));
		});
	}

	#outOfMemory(): DbError {
		const message = `The JavaScript code takes too much memory, javascript_max_memory_bytes=${this.#options.maxMemory}`;
		return new DbError("UDF_MEMORY_THRESHOLD_EXCEEDED", message);
	}

	/** Answers a question of the code, which stands still until then. */
	async #answer(question: CodeQuestion): Promise<void> {
		this.#reply((await this.#options.answer?.(question)) ?? { kind: "problem", text: "Failed to load dictionary" });
	}

	#reply(answer: QuestionAnswer): void {
		if (this.hasFailed) return;
		const { questions, answered } = this.#thread;
		questions.postMessage(answer);
		Atomics.add(answered, 0, 1);
		Atomics.notify(answered, 0);
	}

	protected override serve(canRepeat: boolean): boolean {
		const { receiveMessageOnPort } = nodeModule("node:worker_threads")!;
		const asked = receiveMessageOnPort(this.#thread.questions) as { message: CodeQuestion } | undefined;
		if (!asked) return false;
		if (canRepeat) void this.#answer(asked.message);
		else this.#reply({ kind: "problem", text: "Dictionaries can only be used where the function gets rows, in this query" });
		return true;
	}

	/** The limit of the thread does not count buffers, and has no effect in a process that was started with `--max-old-space-size`. */
	async #checkMemory(): Promise<void> {
		const worker = this.#thread.worker as Worker & { getHeapStatistics?(): Promise<HeapStatistics> };
		const memory = await worker.getHeapStatistics?.().catch(() => undefined);
		if (memory && memory.used_heap_size + memory.external_memory > this.#limit) this.fail(this.#outOfMemory());
	}

	protected override onWork(isWorking: boolean): void {
		clearInterval(this.#watch);
		this.#watch = isWorking ? setInterval(() => void this.#checkMemory(), WATCH) : undefined;
		this.#watch?.unref();
	}

	protected override end(): void {
		this.#thread.end();
	}

	protected override responseIn(message: CodeResponse): CodeResponse {
		return message;
	}

	protected override pass(program: number, request: AnyRequest): void {
		const buffers: ArrayBuffer[] = [];
		let own = request as CodeRequest;
		if ("args" in own) own = { ...own, args: own.args.map((column) => ownCopy(column, buffers)) };
		else if ("data" in own) own = { ...own, data: ownCopy(own.data, buffers) };
		this.#thread.port.postMessage([program, own, this.#options.maxMemory] satisfies ThreadRequest, buffers);
	}
}

/** Undefined where there are no such threads. */
export function workerHosts(): CodeHostFactory | undefined {
	const threads = nodeModule("node:worker_threads");
	return threads && ((options) => new WorkerHost(threads, options));
}
