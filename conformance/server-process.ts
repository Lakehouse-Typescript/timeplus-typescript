/** Servers of their own for programs that kill them or keep them busy: this project's, or a real Proton. */

import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Usage } from "./server-watch.ts";

export interface ServerOptions {
	/** Folder for the data and the log. */
	readonly folder: string;
	/** The first of six ports. */
	readonly port: number;
	/** The program of a real Proton, or a bundle of `src/cli.ts`; without it the source of this project runs. */
	readonly program?: string | undefined;
	readonly nodeOptions?: readonly string[];
	/** Writes down what the process takes, see `server-watch.ts`. */
	readonly isWatched?: boolean;
	/** More values for the configuration. */
	readonly config?: Readonly<Record<string, string>>;
	/** More variables for the environment. */
	readonly environment?: Readonly<Record<string, string>>;
}

export interface Answer {
	/** 0 if there was no error, and -1 if the server went away. */
	readonly code: number;
	readonly text: string;
}

// With a connection for each request nobody sends one just when the server closes a connection that was quiet for too long.
const headers = { authorization: `Basic ${btoa("proton:proton@t+")}`, connection: "close" };
const sleep = (milliseconds: number): Promise<void> => new Promise((done) => setTimeout(done, milliseconds));

export class ServerProcess {
	readonly folder: string;
	readonly isReal: boolean;
	readonly #options: ServerOptions;
	#child: ChildProcess | undefined;
	#ended: Promise<void> = Promise.resolve();

	constructor(options: ServerOptions) {
		this.#options = options;
		this.folder = resolve(options.folder);
		this.isReal = options.program !== undefined && !options.program.endsWith("js");
	}

	get data(): string {
		return join(this.folder, "data");
	}

	/** Folder of the logs of all streams. */
	get logs(): string {
		return this.isReal ? join(this.folder, "proton-data/nativelog") : join(this.data, "nativelog");
	}

	get pid(): number | undefined {
		return this.#child?.pid;
	}

	get isRunning(): boolean {
		return this.#child !== undefined && this.#child.exitCode === null && this.#child.signalCode === null;
	}

	get url(): string {
		return `http://127.0.0.1:${this.#options.port}`;
	}

	/** Port of the native protocol. */
	get tcpPort(): number {
		return this.#options.port + 1;
	}

	/** Everything that the server has written about errors. */
	get output(): string {
		return readFileSync(join(this.folder, "output.txt"), "utf8");
	}

	/** What the process has taken in each second, if it is watched. */
	get usage(): Usage[] {
		const lines = readFileSync(join(this.folder, "usage.jsonl"), "utf8").trimEnd().split("\n");
		return lines.map((line) => JSON.parse(line) as Usage);
	}

	/** Number of files, sockets and the like that the process has open. */
	get openFiles(): number {
		return readdirSync(`/proc/${this.pid}/fd`).length;
	}

	/** Starts the process, without waiting until it answers. `more` is added to the environment. */
	spawn(more: Readonly<Record<string, string>> = {}): void {
		const { port, program, nodeOptions = [], isWatched = false, config = {}, environment = {} } = this.#options;
		const { folder, data } = this;
		mkdirSync(data, { recursive: true });
		const values = {
			path: `${data}/`,
			tmp_path: `${data}/tmp/`,
			user_files_path: `${data}/user_files/`,
			format_schema_path: `${data}/format_schemas/`,
			"query_state_checkpoint.path": `${data}/checkpoint/`,
			query_state_spill_path: `${data}/query_states_spilled/`,
			listen_host: "127.0.0.1",
			"node.http.port": port,
			"node.tcp.port": port + 1,
			"node.table_http.port": port + 2,
			"node.table_tcp.port": port + 3,
			"node.postgresql.port": port + 4,
			"prometheus.port": port + 5,
			"logger.log": join(folder, "server.log"),
			"logger.errorlog": join(folder, "server.err.log"),
			"logger.level": "information",
			"logger.console": "0",
			...config,
		};
		const args = ["server", "--", ...Object.entries(values).map(([name, value]) => `--${name}=${value}`)];
		const sources = join(import.meta.dirname, "..");
		const node = [process.execPath, "--experimental-strip-types", "--no-warnings", ...nodeOptions];
		if (isWatched) node.push(`--import=${join(sources, "conformance/server-watch.ts")}`);
		const command = this.isReal ? [program!, ...args] : [...node, program ? resolve(program) : join(sources, "src/cli.ts"), ...args];
		const child = spawn(command[0]!, command.slice(1), {
			cwd: folder,
			env: { ...process.env, PROTON_WATCHDOG_ENABLE: "0", ...environment, ...more },
			stdio: ["ignore", "pipe", "pipe"],
		});
		const output = createWriteStream(join(folder, "output.txt"), { flags: "a" });
		child.stdout!.pipe(output, { end: false });
		child.stderr!.pipe(output, { end: false });
		this.#child = child;
		this.#ended = new Promise((done) => {
			child.once("exit", () => {
				output.end();
				done();
			});
		});
	}

	/** Starts the server and gives the milliseconds until it answers. Throws if it ends before that. */
	async start(patience = 60_000): Promise<number> {
		const begin = performance.now();
		if (!this.isRunning) this.spawn();
		while (this.isRunning && performance.now() - begin < patience) {
			if ((await this.query("select 1")).code === 0) return Math.round(performance.now() - begin);
			await sleep(20);
		}
		throw new Error(`The server does not start: ${this.output.slice(-2000)}`);
	}

	/** Ends the process with a signal and waits until it is gone. */
	async stop(signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
		if (this.isRunning) this.#child!.kill(signal);
		await this.#ended;
	}

	/** Waits until the process has ended, but not longer than some milliseconds. Says whether it has. */
	async whenEnded(patience: number): Promise<boolean> {
		await Promise.race([this.#ended, sleep(patience)]);
		return !this.isRunning;
	}

	request(sql: string, settings: Readonly<Record<string, string>> = {}, signal?: AbortSignal): Promise<Response> {
		const query = new URLSearchParams({ default_format: "TabSeparated", ...settings });
		// Another user has no password here.
		const { authorization, ...others } = headers;
		const own = settings.user === undefined ? headers : others;
		return fetch(`${this.url}/?${query}`, { method: "POST", body: sql, headers: own, ...(signal && { signal }) });
	}

	/** Runs a statement to its end. */
	async query(sql: string, settings: Readonly<Record<string, string>> = {}): Promise<Answer> {
		try {
			const response = await this.request(sql, settings);
			const text = await response.text();
			const code = response.headers.get("x-timeplus-exception-code") ?? /Code: (\d+)\. DB::/.exec(text)?.[1];
			if (code === undefined && !response.ok) return { code: -2, text };
			return { code: Number(code ?? 0), text: text.trimEnd() };
		} catch (error) {
			return { code: -1, text: String((error as Error).cause ?? error) };
		}
	}

	/** Runs a statement that has to work. */
	async run(sql: string, settings: Readonly<Record<string, string>> = {}): Promise<string> {
		const { code, text } = await this.query(sql, settings);
		if (code !== 0) throw new Error(`${text} <- ${sql.slice(0, 300)}`);
		return text;
	}

	/** Reads a query that does not end line by line, until `wants` gives false for a line or nothing has come for `quiet` milliseconds. */
	async follow(sql: string, wants: (line: string) => boolean, quiet: number): Promise<void> {
		const abort = new AbortController();
		const decoder = new TextDecoder();
		let rest = "";
		const say = (line: string): void => {
			if (/^Code: \d+\. DB::/.test(line)) throw new Error(`${line} <- ${sql}`);
			if (line !== "" && !abort.signal.aborted && !wants(line)) abort.abort();
		};
		let last = performance.now();
		// The break behind a row comes with the next row, so after a while without news the rest is a row.
		const timer = setInterval(() => {
			const silence = performance.now() - last;
			if (silence > 200 && rest !== "") {
				say(rest);
				rest = "";
			}
			if (silence > quiet) abort.abort();
		}, 50);
		try {
			const response = await this.request(sql, {}, abort.signal);
			for await (const bytes of response.body!) {
				last = performance.now();
				const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
				rest = lines.pop()!;
				for (const line of lines) say(line);
			}
		} catch (error) {
			if (!abort.signal.aborted) throw error;
		} finally {
			clearInterval(timer);
			abort.abort();
		}
	}
}

export { sleep };
