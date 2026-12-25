import type * as Processes from "node:child_process";
import type * as Threads from "node:worker_threads";

export interface RelayData {
	readonly port: Threads.MessagePort;
	/** Counts the messages that have come from the process, and has the number of the process behind it. */
	readonly signal: Int32Array;
	readonly command: string;
	readonly args: readonly string[];
	/** Variables besides those of the engine. */
	readonly env: Readonly<Record<string, string>>;
}

/** Asks the process to stop what it does. */
export const interruption = "interrupt";

/** The two parts of a message, or a reason why there will be no more. */
export type RelayMessage = { readonly json: Uint8Array; readonly memory: Uint8Array } | { readonly end: string };

/**
 * Stands between the engine and a process. It runs in a thread of its own, so that the engine can stand still until an answer has come.
 * The thread gets the text of this function; so nothing from outside of it can be used here.
 */
export function relay(): void {
	const { workerData } = process.getBuiltinModule("node:worker_threads") as typeof Threads;
	const { spawn } = process.getBuiltinModule("node:child_process") as typeof Processes;
	const { port, signal, command, args, env } = workerData as RelayData;
	let child: Processes.ChildProcess | undefined;
	let hasEnded = false;

	const send = (message: RelayMessage, buffers: ArrayBuffer[] = []): void => {
		port.postMessage(message, buffers);
		Atomics.add(signal, 0, 1);
		Atomics.notify(signal, 0);
	};
	const end = (reason: string): void => {
		if (!hasEnded) send({ end: reason });
		hasEnded = true;
	};
	// If there is no memory for the process or for an answer, only this query fails and not the whole server.
	process.on("uncaughtException", (error) => {
		end(error.message);
		child?.kill("SIGKILL");
	});

	// What the code prints goes where the messages of the server go.
	child = spawn(command, args, { stdio: ["pipe", 2, 2, "pipe", "pipe"], env: { ...process.env, ...env } });
	const stdin = child.stdin!;
	const input = child.stdio[3] as import("node:net").Socket;
	const output = child.stdio[4] as import("node:net").Socket;
	Atomics.store(signal, 1, child.pid ?? 0);
	child.on("error", (error) => end(error.message));
	child.on("close", (code, killedBy) => end(killedBy ? `it was ended by ${killedBy}` : `it has ended with code ${code}`));
	// The process has gone, and will say so.
	for (const stream of [input, output, stdin]) stream.on("error", () => {});

	port.on("message", (message: Uint8Array | typeof interruption) => {
		if (typeof message === "string") stdin.write("!");
		else input.write(message);
	});

	/** The part that is being read: the lengths, then the text, then the memory of the arrays. */
	const parts: Uint8Array<ArrayBuffer>[] = [];
	let part = new Uint8Array(8);
	let filled = 0;
	const next = (): void => {
		parts.push(part);
		filled = 0;
		if (parts.length === 3) {
			const [, json, memory] = parts as [Uint8Array, Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>];
			parts.length = 0;
			part = new Uint8Array(8);
			send({ json, memory }, [json.buffer, memory.buffer]);
			return;
		}
		const lengths = new DataView(parts[0]!.buffer);
		part = new Uint8Array(lengths.getUint32(parts.length === 1 ? 0 : 4, true));
		if (part.length === 0) next();
	};
	output.on("data", (chunk: Uint8Array) => {
		for (let at = 0; at < chunk.length; ) {
			const taken = chunk.subarray(at, at + part.length - filled);
			part.set(taken, filled);
			filled += taken.length;
			at += taken.length;
			if (filled === part.length) next();
		}
	});
}
