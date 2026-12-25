import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants, mkdirSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { cannotStart, type ScriptInput, type ScriptProcess, type Scripts } from "./scripts.ts";

class NodeInput implements ScriptInput {
	readonly #stream: Writable;
	#error: Error | undefined;

	constructor(stream: Writable) {
		this.#stream = stream;
		stream.on("error", (error) => {
			this.#error = error;
		});
	}

	write(bytes: Uint8Array): Promise<void> {
		return new Promise((resolve, reject) => {
			if (this.#error) reject(this.#error);
			else this.#stream.write(bytes, (error) => (error ? reject(error) : resolve()));
		});
	}

	close(): void {
		this.#stream.end();
	}
}

class NodeProcess implements ScriptProcess {
	readonly inputs: readonly ScriptInput[];
	readonly #process: ChildProcess;
	readonly #output: AsyncIterator<Uint8Array>;
	readonly #failure: Promise<never>;

	constructor(path: string, args: readonly string[], inputs: number) {
		const extra = Array.from({ length: Math.max(0, inputs - 1) }, () => "pipe" as const);
		this.#process = spawn(path, args, { stdio: ["pipe", "pipe", "ignore", ...extra] });
		this.#failure = new Promise((_, reject) => {
			this.#process.once("error", (error) => reject(cannotStart(path, error)));
		});
		this.#failure.catch(() => {});
		const { stdio } = this.#process;
		this.inputs = [stdio[0], ...stdio.slice(3)].map((stream) => new NodeInput(stream as Writable));
		this.#output = (stdio[1] as Readable)[Symbol.asyncIterator]();
	}

	async read(): Promise<Uint8Array | undefined> {
		const { value, done } = await Promise.race([this.#output.next(), this.#failure]);
		return done ? undefined : value;
	}

	stop(seconds: number): void {
		for (const input of this.inputs) input.close();
		(this.#process.stdio[1] as Readable).destroy();
		if (this.#process.exitCode !== null || this.#process.signalCode !== null) return;
		const timer = setTimeout(() => this.#process.kill("SIGTERM"), seconds * 1000);
		this.#process.once("exit", () => clearTimeout(timer));
		timer.unref();
		this.#process.unref();
	}
}

/** Finds a program as a shell does. */
export function programPath(name: string): string | undefined {
	return (process.env.PATH ?? "")
		.split(delimiter)
		.map((folder) => join(folder, name))
		.find((path) => {
			try {
				accessSync(path, constants.X_OK);
				return true;
			} catch {
				return false;
			}
		});
}

/** Runs the programs in a folder of the disk. */
export class NodeScripts implements Scripts {
	readonly folder: string;

	constructor(folder: string) {
		this.folder = resolve(folder);
		mkdirSync(this.folder, { recursive: true });
	}

	exists(path: string): boolean {
		try {
			accessSync(join(this.folder, path), constants.F_OK);
			return true;
		} catch {
			return false;
		}
	}

	start(path: string, args: readonly string[], inputs: number): ScriptProcess {
		return new NodeProcess(join(this.folder, path), args, inputs);
	}

	shell(command: string): ScriptProcess {
		return new NodeProcess("/bin/sh", ["-c", command], 1);
	}

	get python(): string | undefined {
		return programPath("python3");
	}
}
