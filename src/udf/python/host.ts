import type { Worker } from "node:worker_threads";
import { DbError } from "../../common/errors.ts";
import { nodeModule } from "../../common/node.ts";
import type { AnyRequest, AnyResponse, CodeHostFactory, CodeHostOptions } from "../code-host.ts";
import { type Channel, ThreadHost } from "../thread-host.ts";
import { packFrame, unpackFrame } from "./frames.ts";
import { pythonKernel } from "./kernel.ts";
import { type PythonInstallation, pythonEnvironment } from "./packages.ts";
import { interruption, type RelayData, type RelayMessage, relay } from "./relay.ts";

/** Processes of Python for the code of functions. Each belongs to one query at a time. */

type Threads = typeof import("node:worker_threads");

/** Milliseconds that the engine may stand still for an answer. */
const LONGEST_BLOCK = 60_000;
/** Milliseconds that code has for its end. */
const LONGEST_GOODBYE = 5_000;
/** Processes that wait for the next query. What they have imported stays there. */
const MOST_IDLE = 4;

/** Reads the kernel from where the requests come later, so that lists of processes do not show all of it. */
const START = `import os, sys
sys.path[:] = filter(None, sys.path)
size = int.from_bytes(os.read(3, 4), "little")
text = b""
while len(text) < size:
    text += os.read(3, size - len(text)) or os._exit(0)
exec(text)`;

/** A process with the thread that talks to it. */
class PythonProcess implements Channel {
	readonly port: Channel["port"];
	readonly signal = new Int32Array(new SharedArrayBuffer(8));
	readonly #worker: Worker;
	/** Why nothing can be asked of it any more. */
	ended: string | undefined;

	constructor({ Worker, MessageChannel }: Threads, python: PythonInstallation) {
		const { port1, port2 } = new MessageChannel();
		this.port = port1;
		this.#worker = new Worker(`"use strict"; const __name = (value) => value; (${relay})();`, {
			eval: true,
			execArgv: [],
			workerData: {
				port: port2,
				signal: this.signal,
				command: python.command,
				args: ["-u", "-c", START],
				env: pythonEnvironment(python),
			} satisfies RelayData,
			transferList: [port2],
		});
		this.#worker.on("error", (error) => {
			this.ended ??= error instanceof Error ? error.message : String(error);
		});
		this.#worker.unref();
		this.port.on("message", (message: RelayMessage) => {
			if ("end" in message) this.ended = message.end;
		});
		const kernel = new TextEncoder().encode(pythonKernel);
		this.port.postMessage(new Uint8Array(Uint32Array.of(kernel.length).buffer));
		this.port.postMessage(kernel, [kernel.buffer as ArrayBuffer]);
	}

	send(message: object): void {
		const frame = packFrame(message);
		this.port.postMessage(frame, [frame.buffer]);
	}

	/** Ends what the code still does, and lets it forget everything. Tells whether the process can be used again. */
	sayGoodbye(answers: number): Promise<boolean> {
		return new Promise((resolve) => {
			let left = answers + 1;
			const alarm = setTimeout(() => done(false), LONGEST_GOODBYE);
			const done = (isUsable: boolean) => {
				clearTimeout(alarm);
				this.port.off("message", receive);
				this.port.unref();
				resolve(isUsable);
			};
			const receive = (message: RelayMessage) => {
				if ("end" in message || --left === 0) done(!("end" in message));
			};
			this.port.on("message", receive);
			if (answers > 0) this.port.postMessage(interruption);
			this.send({ program: 0, request: null, isAwaited: true });
		});
	}

	end(): void {
		const id = Atomics.load(this.signal, 1);
		// Code that is busy would not notice that its input is closed.
		if (id > 0 && this.ended === undefined) {
			try {
				process.kill(id, "SIGKILL");
			} catch {
				// It has just come to an end.
			}
		}
		this.ended ??= "it was stopped";
		this.port.close();
		void this.#worker.terminate();
	}
}

/** Processes that wait for the next query. */
class ProcessPool {
	readonly #start: () => PythonProcess;
	#idle: PythonProcess[] = [];
	/** Those that were started since the last {@link renew}. */
	#current = new WeakSet<PythonProcess>();

	constructor(start: () => PythonProcess) {
		this.#start = start;
	}

	take(): PythonProcess {
		let process = this.#idle.pop();
		while (process && process.ended !== undefined) process = this.#idle.pop();
		process ??= this.#start();
		this.#current.add(process);
		return process;
	}

	wants(process: PythonProcess): boolean {
		return process.ended === undefined && this.#idle.length < MOST_IDLE && this.#current.has(process);
	}

	give(process: PythonProcess): void {
		this.#idle.push(process);
	}

	renew(): void {
		for (const process of this.#idle) process.end();
		this.#idle = [];
		this.#current = new WeakSet();
	}
}

export interface PythonHosts {
	readonly open: CodeHostFactory;
	/** New queries get new processes, which see what has been installed. */
	renew(): void;
}

class PythonHost extends ThreadHost<RelayMessage> {
	protected override readonly sharesStates = true;
	readonly #process: PythonProcess;
	readonly #pool: ProcessPool;
	readonly #canSayGoodbye: boolean;

	constructor(process: PythonProcess, pool: ProcessPool, options: CodeHostOptions) {
		super(process, "Python", LONGEST_BLOCK, options);
		this.#process = process;
		this.#pool = pool;
		this.#canSayGoodbye = options.canSayGoodbye ?? false;
	}

	protected override responseIn(message: RelayMessage): AnyResponse | undefined {
		if ("json" in message) return unpackFrame(message.json, message.memory) as AnyResponse;
		this.fail(new DbError("UDF_INTERNAL_ERROR", `The process of Python has gone: ${message.end}`));
		return undefined;
	}

	protected override pass(program: number, request: AnyRequest): void {
		this.#process.send({ program, request });
	}

	protected override end(): void {
		this.#process.end();
	}

	override close(reason?: unknown): void {
		if (this.hasFailed) return;
		const process = this.#process;
		if (this.#canSayGoodbye && process.ended === undefined) {
			const answers = this.leave(reason instanceof DbError ? reason : new DbError("QUERY_WAS_CANCELLED", "Query was cancelled"));
			void process.sayGoodbye(answers).then((isUsable) => {
				if (isUsable && this.#pool.wants(process)) this.#pool.give(process);
				else process.end();
			});
			return;
		}
		if (this.isBusy || !this.#pool.wants(process)) {
			super.close(reason);
			return;
		}
		this.leave(new DbError("QUERY_WAS_CANCELLED", "Query was cancelled"));
		process.send({ program: 0, request: null });
		this.#pool.give(process);
	}
}

/** Undefined where no processes can be started. */
export function pythonHosts(python: PythonInstallation): PythonHosts | undefined {
	const threads = nodeModule("node:worker_threads");
	if (!threads) return undefined;
	const pool = new ProcessPool(() => new PythonProcess(threads, python));
	return { open: (options) => new PythonHost(pool.take(), pool, options), renew: () => pool.renew() };
}
