import type * as Vm from "node:vm";
import type * as Threads from "node:worker_threads";
import type { CodeQuestion, CodeRequest, CodeResponse, QuestionAnswer, Wire } from "../wire.ts";
import type { dictionaryFunctions } from "./dictionaries.ts";
import type { javascriptKernel } from "./kernel.ts";
import type { textCodec } from "./text-codec.ts";

/** What the thread gets when it starts. */
export interface ThreadData {
	readonly port: Threads.MessagePort;
	/** Counts the answers and questions that were sent, for a thread that waits for them. */
	readonly signal: Int32Array;
	/** For what the code asks the engine. */
	readonly questions: Threads.MessagePort;
	/** Counts the answers to those questions. */
	readonly answered: Int32Array;
}

/** `[number of the request, number of the program, request]`. Without a request, the program is forgotten. */
export type ThreadRequest = readonly [id: number, program: number, request: CodeRequest | undefined, maxMemory: number];
export type ThreadResponse = readonly [id: number, response: CodeResponse];

/**
 * Runs in a thread of its own, and answers requests. Its text is sent there, so it uses nothing from outside of itself. The code of
 * each function gets a realm where there is only the language itself.
 */
export function serveThread(kernelText: string, dictionaryText: string, makeCodec: typeof textCodec): void {
	const { process } = globalThis;
	const vm: typeof Vm = process.getBuiltinModule("node:vm");
	const { getHeapStatistics } = process.getBuiltinModule("node:v8");
	const { workerData, receiveMessageOnPort } = process.getBuiltinModule("node:worker_threads") as typeof Threads;
	const { port, signal, questions, answered } = workerData as ThreadData;
	const codec = makeCodec();
	const { add, load, notify, wait } = Atomics;
	const programs = new Map<number, (request: CodeRequest) => CodeResponse>();
	let maxMemory = 0;

	/** What belongs to the engine does not show in the stack of an error. */
	const stackOf = (error: Error, frames: readonly NodeJS.CallSite[]): string => {
		const own = frames.findIndex((frame) => frame.getFileName() === "kernel");
		return [String(error), ...(own < 0 ? frames : frames.slice(0, own))].join("\n    at ");
	};
	const newRealm = (): Vm.Context => {
		const realm = vm.createContext(vm.constants.DONT_CONTEXTIFY, { name: "function" });
		vm.runInContext(`"use strict"; delete globalThis.WebAssembly; Error.prepareStackTrace = ${stackOf}`, realm);
		return realm;
	};

	// Promises and errors of `import()` come from the realm of this function. They must not lead to anything that can do harm.
	const known = new Set(vm.runInContext("Object.getOwnPropertyNames(globalThis)", newRealm()) as string[]);
	known.delete("eval");
	known.delete("Function");
	for (const key of Reflect.ownKeys(globalThis)) if (typeof key === "symbol" || !known.has(key)) Reflect.deleteProperty(globalThis, key);
	for (const one of [() => {}, async () => {}, function* () {}, async function* () {}]) {
		Reflect.deleteProperty(Object.getPrototypeOf(one), "constructor");
	}

	const memoryNames = {
		total_heap_size: "Total Heap Size",
		total_heap_size_executable: "Total Heap Size Executable",
		total_physical_size: "Total Physical Size",
		total_available_size: "Total Available Size",
		used_heap_size: "Used Heap Size",
		heap_size_limit: "Heap Size Limit",
		malloced_memory: "Malloced Memory",
		external_memory: "External Memory",
		peak_malloced_memory: "Peak Malloced Memory",
		does_zap_garbage: "Does Zap Garbage",
		number_of_native_contexts: "Number Of Native Contexts",
		number_of_detached_contexts: "Number Of Detached Contexts",
		total_global_handles_size: "Total Global Handles Size",
		used_global_handles_size: "Used Global Handles Size",
	} as const;

	function checkMemory(fail: (code: string, message: string) => unknown): void {
		const heap = getHeapStatistics();
		const { used_heap_size: used, heap_size_limit: total } = heap;
		const limit = Math.min(total, maxMemory);
		if (used <= limit) return;
		const all = Object.entries(memoryNames).map(([key, name]) => `${name}: ${heap[key as keyof typeof memoryNames]}`);
		fail(
			"UDF_MEMORY_THRESHOLD_EXCEEDED",
			`Current V8 heap size used=${used} bytes, total=${total} bytes, javascript_max_memory_bytes=${maxMemory}, exceed the limit=${limit} bytes, v8 heap stat={${all.join("\t")}}`,
		);
	}

	/** Asks the engine, and stands still until it has answered. */
	function ask(question: CodeQuestion): QuestionAnswer {
		questions.postMessage(question);
		add(signal, 0, 1);
		notify(signal, 0);
		for (;;) {
			const seen = load(answered, 0);
			const received = receiveMessageOnPort(questions) as { message: QuestionAnswer } | undefined;
			if (received) return received.message;
			wait(answered, 0, seen);
		}
	}

	function newProgram(): (request: CodeRequest) => CodeResponse {
		const realm = newRealm() as Vm.Context & Record<string, unknown>;
		const run = (text: string): unknown =>
			vm.runInContext(`"use strict"; { const __name = (value) => value; (${text}) }`, realm, { filename: "kernel" });
		const makeKernel = run(kernelText) as typeof javascriptKernel;
		return makeKernel({
			...codec,
			self: realm,
			compile(source, name, globals) {
				const script = new vm.Script(source, { filename: "<anonymous>" });
				Object.assign(realm, globals);
				return () => {
					script.runInContext(realm);
					return realm[name];
				};
			},
			checkMemory,
			ask,
			makeDictionaryFunctions: run(dictionaryText) as typeof dictionaryFunctions,
		});
	}

	/** Buffers of the answer go to the other thread without being copied. */
	function buffersOf(column: Wire | undefined, found: ArrayBuffer[]): ArrayBuffer[] {
		if (!column || column.kind === "none") return found;
		if (column.kind === "tuple") {
			for (const element of column.elements) buffersOf(element, found);
			return found;
		}
		if (column.kind === "text") found.push(column.offsets.buffer as ArrayBuffer, column.chars.buffer as ArrayBuffer);
		else if (column.kind === "array") found.push(column.offsets.buffer as ArrayBuffer);
		else if (column.kind === "nullable") found.push(column.nulls.buffer as ArrayBuffer);
		else found.push(column.data.buffer as ArrayBuffer);
		if (column.kind === "array" || column.kind === "nullable") buffersOf(column.data, found);
		return found;
	}

	port.on("message", ([id, number, request, limit]: ThreadRequest) => {
		if (!request) {
			programs.delete(number);
			return;
		}
		maxMemory = limit;
		let program = programs.get(number);
		if (!program) {
			program = newProgram();
			programs.set(number, program);
		}
		const response = program(request);
		port.postMessage([id, response] satisfies ThreadResponse, buffersOf(response.data, []));
		add(signal, 0, 1);
		notify(signal, 0);
	});
}
