import type { Block } from "../common/block.ts";
import { stringToBytes } from "../common/bstr.ts";
import { DbError, toDbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import { randomUuid } from "../common/uuid.ts";
import { VERSION } from "../common/version.ts";
import { LocalEngine } from "../engine.ts";
import { QueryContext, Session } from "../interpreter/context.ts";
import { applySettingsOf } from "../interpreter/execute.ts";
import { changeSettings } from "../interpreter/setting-changes.ts";
import { type AnyNode, formatNode, type InsertQuery, parseQueryPipe, type Statement, walk } from "../parser/index.ts";
import { parseNextStatement, parseStatement } from "../parser/parse.ts";
import type { ColumnDescription } from "../storage/columns.ts";
import { colourQuery } from "./coloured-query.ts";
import { describeSyntaxError, errorDisplay, type RemoteError, RemoteFailure } from "./errors.ts";
import { type ExternalTable, rowsOfExternalTable } from "./external-tables.ts";
import { inlineEnd, insertRows } from "./insert-data.ts";
import type { Packet, ServerLink } from "./link.ts";
import { outputs, print, printError, ResultOutput } from "./result-output.ts";
import { endWithComment, type Hints, lineEnd, readHints, skipBlank, skipQuery, skipSpaces, tagsLength } from "./script.ts";
import type { StandardInput } from "./stdin.ts";
import { type EventsPrinter, logText, type ProgressLine } from "./terminal.ts";

export interface RunnerOptions {
	readonly link: ServerLink;
	/** Settings that were given to the client, which it sends with each query. They change with `SET`. */
	readonly settings: Settings;
	readonly parameters: Map<string, string>;
	readonly format: string;
	readonly isDefaultFormat: boolean;
	readonly insertFormat: string;
	readonly insertBlockSize: number;
	readonly isInteractive: boolean;
	readonly isMultiquery: boolean;
	/** The engine is in this process: its errors end the program with a short text. */
	readonly isLocal: boolean;
	readonly echoes: boolean;
	readonly ignoresErrors: boolean;
	readonly printsTime: boolean;
	/** Hints in comments say which errors are right. */
	readonly isTest: boolean;
	readonly pager: string;
	readonly queryId: string | undefined;
	readonly externalTables: readonly ExternalTable[];
	readonly input: StandardInput;
	readonly progress: ProgressLine;
	/** Undefined if they are not to be printed. */
	readonly events: EventsPrinter | undefined;
	/** Takes the log of the server instead of the standard error. */
	readonly writeLog: ((text: string) => void) | undefined;
}

/** An error of the client while it writes a result; the text of the first one is inside. */
const localError = (error: DbError): DbError => new DbError(error.code, `${error.display()} (version ${VERSION})`);

/** `INSERT` with its rows in the text, which the client reads and sends as blocks. */
const hasOwnData = (statement: Statement, settings: Settings): statement is InsertQuery & { dataStart: number } =>
	statement.kind === "insert" && statement.dataStart !== undefined && !settings.bool("async_insert");

/** `INSERT … SELECT … FROM input('…')` */
function readsInput({ select }: InsertQuery): boolean {
	let isFound = false;
	if (select) {
		walk(select as AnyNode, (node) => {
			const { kind, name } = node as { kind?: string; name?: string };
			if (kind === "function" && name === "input") isFound = true;
			return !isFound;
		});
	}
	return isFound;
}

const seconds = (value: number): string => value.toFixed(3);

/** Runs queries as the command line client does: sends them, reads rows for them, writes their results and errors. */
export class QueryRunner {
	readonly options: RunnerOptions;
	/** Of the last query. */
	serverError: RemoteError | undefined;
	clientError: DbError | undefined;
	#isCancelled = false;
	#output: ResultOutput | undefined;
	#rows = 0;
	#hasOutput = false;
	/** The query ended with `\G`. */
	#isVertical = false;
	#session: Session | undefined;
	/** With the settings of the last query. */
	#context: QueryContext | undefined;

	constructor(options: RunnerOptions) {
		this.options = options;
	}

	get hasError(): boolean {
		return this.serverError !== undefined || this.clientError !== undefined;
	}

	/** Runs the text of one query or, if several are allowed, of all. False if nothing more is to be run. */
	async run(text: string, isVertical = false): Promise<boolean> {
		this.#isVertical = isVertical;
		if (this.options.isMultiquery) return this.#runAll(text);
		await this.#runOne(text);
		return true;
	}

	#parserOptions(): { clickhouseCompatible: boolean } {
		return { clickhouseCompatible: this.options.settings.bool("is_clickhouse_compatible") };
	}

	/** Gives nothing if the text is wrong and that has been told already. */
	#parse(query: string, parse: () => { statement: Statement; end: number }): { statement: Statement; end: number } | undefined {
		const { isInteractive, ignoresErrors } = this.options;
		try {
			const parsed = parse();
			if (isInteractive) print(`\n${colourQuery(formatNode(parsed.statement, { multiline: true }))}\n\n`);
			return parsed;
		} catch (error) {
			if (!isInteractive && !ignoresErrors) throw error;
			printError(`\n${describeSyntaxError(toDbError(error).message, query)}\n\n`);
			return undefined;
		}
	}

	async #runOne(text: string): Promise<void> {
		const { isInteractive, echoes, settings } = this.options;
		const parsed = this.#parse(text, () => {
			const parse = isInteractive && settings.bool("enable_query_pipe") ? parseQueryPipe : parseStatement;
			return { statement: parse(text, this.#parserOptions()), end: text.length };
		});
		if (!parsed) return;
		const { statement } = parsed;
		const ownData = hasOwnData(statement, settings);
		const inline = ownData ? stringToBytes(text.slice(statement.dataStart)) : undefined;
		try {
			await this.#runQuery(text, ownData ? text.slice(0, statement.dataStart) : text, statement, inline, echoes);
		} catch (error) {
			throw isInteractive ? error : toDbError(error).addMessage(`(in query: ${text})`);
		}
		if (this.hasError) this.#report(text);
	}

	async #runAll(text: string): Promise<boolean> {
		const { isTest, isInteractive, isLocal, ignoresErrors, settings } = this.options;
		let { echoes } = this.options;
		for (let begin = isTest ? tagsLength(text) : 0; ; ) {
			if (!isInteractive && this.#isCancelled) return true;
			begin = skipSpaces(text, begin);
			if (skipBlank(text, begin) >= text.length) return true;
			let parsed: { statement: Statement; end: number } | undefined;
			const start = begin;
			try {
				parsed = this.#parse(text.slice(start), () => parseNextStatement(text, start, this.#parserOptions()));
			} catch (thrown) {
				begin = this.#skipUnreadable(text, begin, toDbError(thrown));
				continue;
			}
			if (!parsed) {
				if (!ignoresErrors) return true;
				begin = skipQuery(text, begin);
				continue;
			}
			const { statement, end } = parsed;
			// Rows in the text go to the end of the line. `VALUES` can end before it with a semicolon.
			let next = end;
			let inline: Uint8Array | undefined;
			let query = text.slice(begin, end);
			if (statement.kind === "insert" && statement.dataStart !== undefined) {
				const { dataStart } = statement;
				next = lineEnd(text, dataStart);
				query = text.slice(begin, next);
				if (hasOwnData(statement, settings)) {
					const bytes = stringToBytes(text.slice(dataStart, next));
					inline = bytes.subarray(0, inlineEnd(statement, bytes));
					query = text.slice(begin, dataStart);
				}
			}
			const full = text.slice(begin, endWithComment(text, next));
			if (inline) next = (statement as { dataStart: number }).dataStart + inline.length;
			const hints = isTest ? readHints(full) : undefined;
			echoes = hints?.echo ?? echoes;
			try {
				await this.#runQuery(full, query, statement, inline, echoes);
			} catch (error) {
				if (isLocal && !isInteractive && !ignoresErrors) throw error;
				this.clientError = localError(toDbError(error));
			}
			if (this.#meetsHints(hints, full)) {
				this.serverError = undefined;
				this.clientError = undefined;
			}
			if (this.hasError) {
				this.#report(full);
				if (!ignoresErrors) return isInteractive;
			}
			begin = endWithComment(text, next);
		}
	}

	/** Goes on behind a line that cannot be parsed if that is what a hint in it says. */
	#skipUnreadable(text: string, begin: number, error: DbError): number {
		const { isLocal, isTest } = this.options;
		if (isLocal || !isTest) throw error;
		const end = lineEnd(text, Math.max(begin, skipBlank(text, begin)));
		const { serverError, clientError } = readHints(text.slice(begin, end));
		if (serverError) throw error.addMessage(`\nExpected server error '${serverError}'.`);
		if (clientError === error.code) return end;
		throw clientError ? error.addMessage(`\nExpected client error: ${clientError}`) : error;
	}

	/** True if there is an error and it is the expected one. */
	#meetsHints(hints: Hints | undefined, query: string): boolean {
		let isMet = this.hasError && (hints?.serverError ?? 0) + (hints?.clientError ?? 0) > 0;
		const { serverError = 0, clientError = 0 } = hints ?? {};
		for (const [kind, expected, error] of [
			["server", serverError, this.serverError],
			["client", clientError, this.clientError],
		] as const) {
			if (expected === 0 || error?.code === expected) continue;
			isMet = false;
			if (!this.hasError) printError(`The query succeeded but the ${kind} error '${expected}' was expected (query: ${query}).\n`);
			else if (!error) printError(`Expected ${kind} error code '${expected}' but got no ${kind} error (query: ${query}).\n`);
			else if (kind === "server") printError(`Expected server error code: ${expected} but got: ${error.code} (query: ${query}).\n`);
			else printError(`Expected client error code '${expected}' but got '${error.code}' (query: ${query}).\n`);
		}
		return isMet;
	}

	#report(query: string): void {
		const { isInteractive, isLocal, ignoresErrors, link } = this.options;
		const { serverError, clientError } = this;
		const place = isInteractive ? "\n" : `(query: ${query})\n`;
		if (isLocal) {
			if (ignoresErrors) return;
			const message = serverError ? errorDisplay(serverError) : clientError!.message;
			if (isInteractive) printError(`Received exception:\n${message}\n\n`);
			else throw serverError ? new RemoteFailure(serverError) : clientError!;
			return;
		}
		if (serverError) printError(`Received exception from server (version ${link.version}):\n${errorDisplay(serverError)}\n${place}`);
		if (clientError) printError(`Error on processing query: ${clientError.message}\n${place}`);
	}

	/** Runs one query. `full` has everything that belongs to it, `text` only what the server gets. */
	async #runQuery(full: string, text: string, statement: Statement, inline: Uint8Array | undefined, echoes: boolean): Promise<void> {
		const { link, settings, isInteractive, progress, events, printsTime } = this.options;
		await this.#finishOutput();
		this.serverError = undefined;
		this.clientError = undefined;
		this.#isCancelled = false;
		if (echoes) print(`${full}\n`);
		const id = isInteractive ? randomUuid() : (this.options.queryId ?? "");
		if (isInteractive) print(`Query id: ${id}\n\n`);
		this.#rows = 0;
		this.#hasOutput = false;
		progress.reset();
		events?.reset();
		this.#session ??= new Session(new LocalEngine({ timeZone: link.timeZone || "UTC" }));
		const context = new QueryContext(this.#session, { settings: settings.clone(), parameters: this.options.parameters });
		applySettingsOf(statement, context);
		await link.ready();
		const sent = { text, statement, id, settings: context.settings, parameters: this.options.parameters };
		const cancel = (): void => {
			// The second one means it.
			if (this.#isCancelled) process.exit(130);
			this.#cancel();
		};
		process.on("SIGINT", cancel);
		this.#context = context;
		try {
			const isInsert = statement.kind === "insert" && !statement.watch && (!statement.select || readsInput(statement));
			if (isInsert && (inline !== undefined || statement.dataStart === undefined)) {
				if (statement.select && statement.format === undefined) {
					throw new DbError("INVALID_USAGE_OF_INPUT", "FORMAT must be specified for function input()");
				}
				const { input } = this.options;
				const hasData = inline !== undefined || statement.infile !== undefined;
				if (!hasData && (isInteractive || (!input.isTerminal && (await input.isAtEnd())))) {
					throw new DbError("NO_DATA_TO_INSERT", "No data to insert");
				}
				await link.sendQuery(sent);
				await this.#insert(statement, inline, context);
			} else {
				await link.sendQuery(sent);
				await this.#receiveResult(statement, context);
			}
		} finally {
			process.off("SIGINT", cancel);
			progress.clear();
		}
		if (!this.hasError) this.#keepChanges(statement);
		if (events) this.#log(events.rest());
		const elapsed = seconds(progress.elapsed);
		if (isInteractive)
			print(`\n${this.#rows} row${this.#rows === 1 ? "" : "s"} in set. Elapsed: ${elapsed} sec. ${progress.summary()}\n\n`);
		else if (printsTime) printError(`${elapsed}\n`);
	}

	/** What the server has done for its session counts for the client too. */
	#keepChanges(statement: Statement): void {
		if (statement.kind === "use") this.options.link.database = statement.database;
		if (statement.kind !== "set") return;
		const changes = statement.changes.filter(({ name }) => name !== "profile" && this.options.settings.has(name));
		changeSettings(this.options.settings, changes);
	}

	#cancel(): void {
		const { link, isInteractive, progress } = this.options;
		link.cancel();
		progress.clear();
		if (isInteractive) print("Cancelling query.\n");
		this.#isCancelled = true;
	}

	#log(text: string): void {
		if (text === "") return;
		this.options.progress.clear();
		if (this.options.writeLog) this.options.writeLog(text);
		else outputs.error.write(text);
	}

	async #sendExternalTables(statement: Statement, context: QueryContext): Promise<void> {
		const { externalTables, isLocal, link, input } = this.options;
		if (isLocal) return;
		if (externalTables.length > 0 && statement.kind !== "union") {
			throw new DbError("BAD_ARGUMENTS", "External tables could be sent only with select query");
		}
		for (const table of externalTables) {
			for await (const block of rowsOfExternalTable(table, input, context)) await link.sendBlock(block, table.name);
		}
		await link.sendBlock(undefined);
	}

	async #receiveResult(statement: Statement, context: QueryContext): Promise<void> {
		const { link, isInteractive } = this.options;
		await this.#sendExternalTables(statement, context);
		const limit = this.options.settings.number("receive_timeout");
		let heard = performance.now();
		const timer = setInterval(() => {
			const waited = (performance.now() - heard) / 1000;
			if (this.options.isLocal || this.#isCancelled || waited <= limit) return;
			print(`Timeout exceeded while receiving data from server. Waited for ${Math.floor(waited)} seconds, timeout is ${limit} seconds.\n`);
			this.#cancel();
		}, 1000);
		let failure: DbError | undefined;
		try {
			for (;;) {
				const packet = await link.receive();
				heard = performance.now();
				try {
					if (!(await this.#take(packet, statement, failure !== undefined))) break;
				} catch (error) {
					failure ??= localError(toDbError(error));
					link.cancel();
				}
				heard = performance.now();
			}
		} finally {
			clearInterval(timer);
		}
		if (failure) throw failure;
		if (this.#isCancelled && isInteractive) print("Query was cancelled.\n");
	}

	#outputFor(block: Block, statement: Statement): ResultOutput {
		const { format, isDefaultFormat, isInteractive, pager } = this.options;
		this.#output ??= new ResultOutput(block, statement, {
			settings: this.#context!.settings,
			format,
			isDefaultFormat,
			isInteractive,
			isVertical: this.#isVertical,
			pager,
		});
		return this.#output;
	}

	/** False if this was the last packet. */
	async #take(packet: Packet, statement: Statement, isDeaf: boolean): Promise<boolean> {
		const { progress, events, isInteractive } = this.options;
		const isQuiet = isDeaf || this.#isCancelled;
		switch (packet.kind) {
			case "data": {
				const { block } = packet;
				if (isQuiet || block.columns.length === 0) return true;
				this.#rows += block.rows;
				const output = this.#outputFor(block, statement);
				if (block.rows === 0) return true;
				if (!output.isFile) progress.clear();
				const wait = output.write(block);
				if (wait) await wait;
				this.#hasOutput = true;
				if (progress.progress.readRows > 0) progress.show();
				return true;
			}
			case "totals":
				if (!isQuiet) this.#outputFor(packet.block, statement).setTotals(packet.block);
				return true;
			case "extremes":
				if (!isQuiet) this.#outputFor(packet.block, statement).setExtremes(packet.block);
				return true;
			case "progress":
				progress.add(packet.progress);
				this.#output?.addProgress(packet.progress);
				return true;
			case "rows before limit":
				this.#output?.setRowsBeforeLimit(packet.rows);
				return true;
			case "log":
				this.#log(logText(packet.block));
				return true;
			case "events":
				if (events) this.#log(events.add(packet.block));
				return true;
			case "columns":
				return true;
			case "exception":
				this.serverError = packet.error;
				progress.clear();
				await this.#finishOutput();
				return false;
			case "end":
				progress.clear();
				if (!isDeaf) await this.#finishOutput();
				this.#output = undefined;
				if (isInteractive && !this.#hasOutput) print("Ok.\n");
				return false;
		}
	}

	async #finishOutput(): Promise<void> {
		const output = this.#output;
		this.#output = undefined;
		try {
			await output?.finish(this.options.progress.elapsed);
		} catch (error) {
			if (this.hasError) return;
			this.clientError = localError(toDbError(error));
		}
	}

	async #insert(statement: InsertQuery, inline: Uint8Array | undefined, context: QueryContext): Promise<void> {
		const { link, input, isInteractive, insertFormat, insertBlockSize } = this.options;
		try {
			await this.#sendExternalTables(statement, context);
			let sample: Block | undefined;
			let columns: readonly ColumnDescription[] = [];
			while (!sample) {
				const packet = await link.receive();
				if (packet.kind === "columns") columns = packet.columns;
				else if (packet.kind === "data") sample = packet.block;
				else if (!(await this.#take(packet, statement, false))) return;
			}
			const rows = insertRows({
				statement,
				inline,
				input: isInteractive || input.isTerminal ? undefined : input,
				sample,
				columns,
				context,
				defaultFormat: insertFormat,
				maxRows: insertBlockSize,
			});
			for await (const block of rows) {
				if (this.#isCancelled || link.hasAnswer) break;
				if (block.rows === 0) continue;
				await link.sendBlock(block);
				this.#rows += block.rows;
			}
			await link.sendBlock(undefined);
			await this.#untilEnd(statement);
		} catch (error) {
			if (link.isOpen) {
				link.cancel();
				await this.#untilEnd(statement);
			}
			throw error;
		}
	}

	async #untilEnd(statement: Statement): Promise<void> {
		while (await this.#take(await this.options.link.receive(), statement, false));
	}
}
