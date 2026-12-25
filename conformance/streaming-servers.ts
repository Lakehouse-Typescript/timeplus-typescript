/** Runs queries over streams on a real Proton server and in the engine of this project, in the same way. */

import { Block } from "../src/common/block.ts";
import { encodeUtf8 } from "../src/common/bstr.ts";
import { DbError } from "../src/common/errors.ts";
import { LocalEngine } from "../src/engine.ts";
import { createOutput, formatSettingsFrom } from "../src/formats/index.ts";
import { QueryContext, Session } from "../src/interpreter/context.ts";
import { executeQuery } from "../src/interpreter/execute.ts";

/** A query that goes on until it is stopped. */
export interface LiveQuery {
	/** The rows so far, as `TabSeparated`, and at the end the error if there was one. */
	readonly lines: string[];
	/** Settled when the query has ended by itself or was stopped. */
	readonly ended: Promise<void>;
	stop(): Promise<void>;
}

export interface StreamingServer {
	/** The messages of errors, with the statements. */
	readonly failures: string[];
	/** Runs a statement to its end. Gives the rows as `TabSeparated`, or `error_code:…`. */
	run(sql: string, queryId?: string): Promise<string>;
	start(sql: string, queryId?: string): LiveQuery;
	/** Whether a query with this id goes on. */
	isRunning(queryId: string): Promise<boolean>;
}

const errorLine = (code: number | string): string => `error_code:${code}`;

/** Puts lines together that come in parts. A row has no line break before the next one comes. */
class LineCollector {
	readonly #lines: string[] = [];
	readonly #decoder = new TextDecoder();
	#rest = "";

	add(bytes: Uint8Array): void {
		const parts = (this.#rest + this.#decoder.decode(bytes, { stream: true })).split("\n");
		this.#rest = parts.pop()!;
		for (const line of parts) this.say(line);
	}

	/** Adds a message behind the rows so far. */
	end(message: string): void {
		if (this.#rest) this.say(this.#rest);
		this.#rest = "";
		this.say(message);
	}

	/** Adds a whole line. An error comes right after the last row. */
	say(line: string): void {
		const error = /Code: (\d+)\. DB::\w+: /.exec(line);
		if (error?.index !== 0) this.#lines.push(error ? line.slice(0, error.index) : line);
		if (error) this.#lines.push(errorLine(error[1]!));
	}

	get lines(): string[] {
		return this.#rest && !this.#rest.includes("DB::Exception") ? [...this.#lines, this.#rest] : [...this.#lines];
	}
}

const url = process.env.PROTON_STREAM_URL ?? "http://localhost:3218";
const user = process.env.PROTON_USER ?? "proton";
const password = process.env.PROTON_PASSWORD ?? "proton@t+";

/** Statements run in a database of their own, so that names cannot clash. */
export class RealServer implements StreamingServer {
	readonly #database: string;
	readonly failures: string[] = [];

	constructor(database: string) {
		this.#database = database;
	}

	#request(sql: string, queryId?: string, signal?: AbortSignal): Promise<Response> {
		const query = new URLSearchParams({ default_format: "TabSeparated", database: this.#database, ...(queryId && { query_id: queryId }) });
		return fetch(`${url}/?${query}`, {
			method: "POST",
			body: sql,
			headers: { authorization: `Basic ${btoa(`${user}:${password}`)}` },
			...(signal && { signal }),
		});
	}

	async isRunning(queryId: string): Promise<boolean> {
		return (await this.run(`select count() from system.processes where query_id = '${queryId}'`)) !== "0";
	}

	async run(sql: string, queryId?: string): Promise<string> {
		const response = await this.#request(sql, queryId);
		const text = await response.text();
		const code = response.headers.get("x-timeplus-exception-code");
		if (code) this.failures.push(`${text.trim()} <- ${sql}`);
		return code ? errorLine(code) : text.replace(/\n$/, "");
	}

	start(sql: string, queryId?: string): LiveQuery {
		const collector = new LineCollector();
		const abort = new AbortController();
		const read = async (): Promise<void> => {
			const response = await this.#request(sql, queryId, abort.signal);
			const code = response.headers.get("x-timeplus-exception-code");
			if (code) {
				this.failures.push(`${(await response.text()).trim()} <- ${sql}`);
				collector.end(errorLine(code));
				return;
			}
			for await (const bytes of response.body!) collector.add(bytes);
		};
		const ended = read().catch((error: unknown) => {
			if (!abort.signal.aborted) collector.end(`${error}`);
		});
		const stop = (): Promise<void> => {
			abort.abort();
			return ended;
		};
		return {
			get lines() {
				return collector.lines;
			},
			ended,
			stop,
		};
	}
}

/** The engine of this project. All statements run in the same database. */
export class OwnServer implements StreamingServer {
	readonly #session: Session;
	readonly failures: string[] = [];
	readonly #prepared: Promise<unknown>;
	readonly #running = new Set<string>();

	constructor(engine: LocalEngine, database: string) {
		this.#session = new Session(engine, "proton");
		this.#prepared = this.#collect(`use ${database}`, new LineCollector());
	}

	static async create(database: string, engine: LocalEngine = new LocalEngine()): Promise<OwnServer> {
		await new OwnServer(engine, "default").run(`create database if not exists ${database}`);
		return new OwnServer(engine, database);
	}

	async #collect(sql: string, collector: LineCollector, queryId?: string, opened?: (close: () => void) => void): Promise<void> {
		const context = new QueryContext(this.#session, { ...(queryId && { queryId }) });
		try {
			const { header, rows, format = "TabSeparated" } = await executeQuery(encodeUtf8(sql), context);
			if (!rows) return;
			opened?.(() => rows.close());
			const output = createOutput(format, header, formatSettingsFrom(context.settings));
			for await (const chunk of rows) {
				if (chunk.rows === 0) continue;
				output.write(
					new Block(
						header.map(({ name, type }, i) => ({ name, type, column: chunk.columns[i]! })),
						chunk.rows,
					),
				);
				collector.add(output.take());
			}
			output.finish();
			collector.add(output.take());
		} catch (error) {
			if (!(error instanceof DbError)) collector.end(`${error instanceof Error ? error.stack : error}`);
			else collector.end(errorLine(error.code));
			this.failures.push(`${error instanceof DbError ? error.display() : error} <- ${sql}`);
			if (process.env.SHOW_ERRORS) console.error(error);
		}
	}

	async isRunning(queryId: string): Promise<boolean> {
		return this.#running.has(queryId);
	}

	async run(sql: string, queryId?: string): Promise<string> {
		await this.#prepared;
		const collector = new LineCollector();
		await this.#collect(sql, collector, queryId);
		return collector.lines.join("\n");
	}

	start(sql: string, queryId?: string): LiveQuery {
		const collector = new LineCollector();
		let close: (() => void) | undefined;
		let isStopped = false;
		// A query that goes on after a restart has its old id.
		const id = /^\s*recover from '([^']+)'/i.exec(sql)?.[1] ?? queryId;
		const ended = this.#prepared.then(() =>
			this.#collect(sql, collector, queryId, (own) => {
				if (id) this.#running.add(id);
				close = own;
				if (isStopped) own();
			}).finally(() => id && this.#running.delete(id)),
		);
		const stop = async (): Promise<void> => {
			isStopped = true;
			close?.();
			await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 500))]);
		};
		return {
			get lines() {
				return collector.lines;
			},
			ended,
			stop,
		};
	}
}
