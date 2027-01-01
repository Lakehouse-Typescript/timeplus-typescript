/// <reference lib="esnext.disposable" preserve="true" />
import { skipBlank, skipQuery } from "../client/script.ts";
import { Block, type Header } from "../common/block.ts";
import { type ByteString, decodeUtf8, encodeUtf8, stringToBytes } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import { randomUuid } from "../common/uuid.ts";
import type { LocalEngine } from "../engine.ts";
import { createOutput, formatSettingsFrom, MissingValues, type OutputFormat, prepareOutput } from "../formats/index.ts";
import { QueryContext, type Session } from "../interpreter/context.ts";
import { executeQuery, type QueryResult as Result } from "../interpreter/execute.ts";
import type { RunningInsert } from "../interpreter/statements/insert.ts";
import { backQuote, type Statement } from "../parser/index.ts";
import type { Chunk } from "../processors/chunk.ts";
import { PlanRun } from "../processors/run.ts";
import { MaterializedViewTable } from "../storage/matview/table.ts";
import { StreamTable } from "../storage/stream/table.ts";
import { checkParameters, checkRows, sqlOf } from "./arguments.ts";
import { publicError } from "./errors.ts";
import { makeArrays, objectMaker, toValues, type ValueOptions } from "./from-columns.ts";
import { type Parameters, parameterValues } from "./parameters.ts";
import { type Append, appenderOf, memberOf, takesNull } from "./to-columns.ts";

declare global {
	/** Empty here, for programs that have neither the types of browsers nor those of Node.js. With them it is theirs. */
	interface AbortSignal {}
}

export type SettingValues = Readonly<Record<string, string | number | bigint | boolean>>;

export interface StatementOptions {
	/** Settings for this statement alone. */
	readonly settings?: SettingValues;
	/** The id by which the query stands in `system.processes`, and by which its checkpoints are found. */
	readonly queryId?: string;
	/** Ends the statement when it is aborted. The statement then throws the reason. */
	readonly signal?: AbortSignal;
}

export interface QueryOptions extends StatementOptions {
	/** What some types become in JavaScript; the options of the connection count where it says nothing. */
	readonly values?: ValueOptions;
	/** `"array"` gives a row as an array of its values, `"object"` as an object with the names of the columns. */
	readonly rowMode?: "object" | "array";
}

type ArrayOptions = QueryOptions & { readonly rowMode: "array" };
type ObjectOptions = QueryOptions & { readonly rowMode?: "object" };
type QueryRow = Record<string, unknown> | unknown[];

export interface InsertOptions extends StatementOptions {
	/** The columns to write. Rows that are arrays have their values in this order. */
	readonly columns?: readonly string[];
	/** Leaves out what rows have beside the columns; without it that is an error. For formats the setting `input_format_skip_unknown_fields` counts. */
	readonly ignoreUnknown?: boolean;
}

export interface ColumnInfo {
	readonly name: string;
	/** The type as SQL has it, such as `nullable(string)`. */
	readonly type: string;
}

export interface QueryResult<Row> {
	readonly columns: readonly ColumnInfo[];
	readonly rows: Row[];
	/** The id by which the query stood in `system.processes`. */
	readonly queryId: string;
}

/** Bytes, or text that stands for its UTF-8 form, in one piece or in many. Pieces may end anywhere. */
export type Data = string | Uint8Array | Iterable<string | Uint8Array> | AsyncIterable<string | Uint8Array>;

/** Lets files leave out `_tp_time` and other columns that have a default. */
const missingColumns: SettingValues = Object.fromEntries(
	["parquet", "arrow", "orc"].map((format) => [`input_format_${format}_allow_missing_columns`, true]),
);

/** Rows of this many are written at once. */
const BATCH = 65_536;

const infoOf = (header: Header): ColumnInfo[] => header.map(({ name, type }) => ({ name: decodeUtf8(name), type: decodeUtf8(type.name) }));

export function setAll(settings: Settings, values: SettingValues = {}): void {
	for (const [name, value] of Object.entries(values)) {
		try {
			settings.set(name, typeof value === "boolean" ? (value ? "1" : "0") : encodeUtf8(String(value)));
		} catch (error) {
			throw error instanceof DbError && error.codeName !== "UNKNOWN_SETTING" ? error.addMessage(encodeUtf8(`setting ${name}`)) : error;
		}
	}
}

/** True if a streaming query ends once it has found enough rows. */
const hasLimit = (statement: Statement): boolean =>
	statement.kind !== "union" || statement.queries.every((query) => query.kind !== "select" || query.limit !== undefined);

/** `name` and `database.name` in quotes, so that names can have any characters. */
const quoteTable = (table: string): string => (/^\w+\.\w+$/.test(table) ? table.split(".") : [encodeUtf8(table)]).map(backQuote).join(".");

const pieceOf = (piece: string | Uint8Array): Uint8Array => (typeof piece === "string" ? stringToBytes(encodeUtf8(piece)) : piece);

async function* piecesOf(data: Data): AsyncGenerator<Uint8Array, void> {
	if (typeof data === "string" || data instanceof Uint8Array) yield pieceOf(data);
	else for await (const piece of data) yield pieceOf(piece);
}

/** Turns the chunks of a result into rows of JavaScript. */
class RowReader<Row> {
	readonly #header: Header;
	readonly #makeRows: (columns: readonly unknown[][], size: number) => unknown[];
	readonly #values: ValueOptions;

	constructor(header: Header, values: ValueOptions, rowMode: QueryOptions["rowMode"]) {
		this.#header = header;
		this.#makeRows = rowMode === "array" ? makeArrays : objectMaker(header.map(({ name }) => decodeUtf8(name)));
		this.#values = values;
	}

	read({ columns, rows }: Chunk): Row[] {
		const values = columns.map((column, i) => toValues(column, this.#header[i]!.type, this.#values));
		return this.#makeRows(values, rows) as Row[];
	}
}

class ConnectionClosed extends DbError {
	constructor() {
		super("ABORTED", "The connection was closed");
	}

	override addMessage(): this {
		return this;
	}
}

/** One statement that runs. */
class Running {
	readonly context: QueryContext;
	readonly result: Result;
	readonly signal: AbortSignal | undefined;
	readonly #end: () => void;

	constructor(context: QueryContext, result: Result, signal: AbortSignal | undefined, end: () => void) {
		this.context = context;
		this.result = result;
		this.signal = signal;
		this.#end = end;
	}

	/** The chunks that have rows. Ends the statement in the end, however that comes. */
	async *chunks(): AsyncGenerator<Chunk, void> {
		const { rows } = this.result;
		try {
			if (rows) for await (const chunk of rows) if (chunk.rows > 0) yield chunk;
			this.signal?.throwIfAborted();
			// A query that waits when it is cancelled ends without an error.
			this.context.checkCancelled();
		} catch (error) {
			throw publicError(error, this.signal);
		} finally {
			this.close();
		}
	}

	/** Like {@link chunks}, but if the connection is closed they just end. */
	async *chunksUntilClosed(): AsyncGenerator<Chunk, void> {
		try {
			yield* this.chunks();
		} catch (error) {
			if (!(this.context.abort.signal.reason instanceof ConnectionClosed)) throw error;
		}
	}

	close(): void {
		this.result.rows?.close();
		this.#end();
	}
}

/** The rows of a query as they come. It runs until {@link close} is called, or until the loop over it is left. */
export class RowStream<Row> implements AsyncIterable<Row>, AsyncDisposable {
	readonly columns: readonly ColumnInfo[];
	readonly queryId: string;
	readonly #running: Running;
	readonly #reader: RowReader<Row>;

	/** @internal */
	constructor(running: Running, reader: RowReader<Row>) {
		this.#running = running;
		this.#reader = reader;
		this.columns = infoOf(running.result.header);
		this.queryId = decodeUtf8(running.context.queryId);
	}

	/** The rows in the groups in which the query gives them, which is faster than one by one. */
	async *batches(): AsyncGenerator<Row[], void> {
		for await (const chunk of this.#running.chunksUntilClosed()) yield this.#reader.read(chunk);
	}

	async *[Symbol.asyncIterator](): AsyncGenerator<Row, void> {
		for await (const batch of this.batches()) yield* batch;
	}

	/** Ends the query. A loop over the rows ends then too. */
	close(): void {
		this.#running.close();
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.close();
	}
}

/** The rows of a query in one of the formats, as bytes. */
export class FormattedStream implements AsyncIterable<Uint8Array> {
	readonly #running: Running;
	readonly #output: OutputFormat;

	/** @internal */
	constructor(running: Running, output: OutputFormat) {
		this.#running = running;
		this.#output = output;
	}

	/** For the header `content-type` of an answer over HTTP. */
	get contentType(): string {
		return this.#output.contentType;
	}

	async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array, void> {
		const output = this.#output;
		const { header, rows } = this.#running.result;
		if (!rows) return;
		const blockOf = ({ columns, rows: count }: Chunk): Block =>
			new Block(
				header.map(({ name, type }, i) => ({ name, type, column: columns[i]! })),
				count,
			);
		for await (const chunk of this.#running.chunksUntilClosed()) {
			output.write(blockOf(chunk));
			output.flush();
			const bytes = output.take();
			if (bytes.length > 0) yield bytes;
		}
		const [totals, extremes] = [rows.totals(), rows.extremes()];
		if (totals) output.totals(blockOf(totals));
		if (extremes) output.extremes(blockOf(extremes));
		if (rows.rowsBeforeLimit !== undefined) output.setRowsBeforeLimit(rows.rowsBeforeLimit);
		output.finish();
		const bytes = output.take();
		if (bytes.length > 0) yield bytes;
	}

	/** All of it in one piece. */
	async bytes(): Promise<Uint8Array> {
		const pieces: Uint8Array[] = [];
		let size = 0;
		for await (const piece of this) {
			pieces.push(piece);
			size += piece.length;
		}
		const all = new Uint8Array(size);
		let at = 0;
		for (const piece of pieces) {
			all.set(piece, at);
			at += piece.length;
		}
		return all;
	}

	async text(): Promise<string> {
		return new TextDecoder().decode(await this.bytes());
	}

	close(): void {
		this.#running.close();
	}
}

/** Collects rows of JavaScript for an `INSERT`. */
class RowWriter {
	readonly #insert: RunningInsert;
	readonly #names: readonly string[];
	readonly #appends: readonly Append[];
	readonly #known: ReadonlySet<string> | undefined;
	#builders;
	#missing = new MissingValues();
	#rows = 0;
	#offset = 0;
	readonly #ready: [Block, MissingValues | undefined][] = [];

	constructor(insert: RunningInsert, ignoresUnknown: boolean) {
		this.#insert = insert;
		this.#names = insert.header.map(({ name }) => decodeUtf8(name));
		this.#appends = insert.header.map(({ type }) => appenderOf(type));
		this.#builders = this.#newBuilders();
		this.#known = ignoresUnknown ? undefined : new Set(this.#names);
	}

	#newBuilders() {
		return this.#insert.header.map(({ type }) => type.builder());
	}

	#checkNames(row: object, index: number): void {
		if (!this.#known) return;
		for (const name of Object.keys(row)) {
			if (this.#known.has(name)) continue;
			const known = this.#names.join(", ");
			throw new DbError(
				"NO_SUCH_COLUMN_IN_STREAM",
				encodeUtf8(`There is no column ${name} to write to in row ${index}. There are: ${known}`),
			);
		}
	}

	/** Returns true when another block is ready to write. */
	add(row: unknown): boolean {
		const index = this.#offset + this.#rows;
		if (row === null || typeof row !== "object") {
			const what = row === null ? "null" : `${typeof row} ${String(row).slice(0, 60)}`;
			throw new DbError("TYPE_MISMATCH", encodeUtf8(`A row must be an object or an array, and row ${index} is ${what}`));
		}
		const { header } = this.#insert;
		const isArray = Array.isArray(row);
		if (isArray && row.length > header.length) {
			throw new DbError("NUMBER_OF_COLUMNS_DOESNT_MATCH", `Row ${index} has ${row.length} values for ${header.length} columns`);
		}
		if (!isArray) this.#checkNames(row, index);
		for (let i = 0; i < header.length; i++) {
			const name = this.#names[i]!;
			const value = isArray ? row[i] : memberOf(row, name);
			if (value === undefined || (value === null && !takesNull(header[i]!.type))) {
				this.#builders[i]!.append(header[i]!.type.defaultValue());
				this.#missing.add(i, this.#rows);
				continue;
			}
			try {
				this.#appends[i]!(this.#builders[i]!, value);
			} catch (error) {
				throw error instanceof DbError ? error.addMessage(encodeUtf8(`column ${name} of row ${index}`)) : error;
			}
		}
		if (++this.#rows < BATCH) return false;
		this.#seal();
		return true;
	}

	#seal(): void {
		const columns = this.#insert.header.map(({ name, type }, i) => ({ name, type, column: this.#builders[i]!.finish() }));
		this.#ready.push([new Block(columns, this.#rows), this.#missing.isEmpty ? undefined : this.#missing]);
		this.#offset += this.#rows;
		this.#builders = this.#newBuilders();
		this.#missing = new MissingValues();
		this.#rows = 0;
	}

	async flush(): Promise<void> {
		if (this.#rows > 0) this.#seal();
		for (const [block, missing] of this.#ready) await this.#insert.write(block, missing);
		this.#ready.length = 0;
	}
}

/** Runs statements for one user, with settings and temporary streams of its own. Statements can run side by side. */
export class Connection implements AsyncDisposable {
	/** @internal */
	readonly engine: LocalEngine;
	readonly #session: Session;
	readonly #values: ValueOptions;
	readonly #running = new Set<QueryContext>();
	#isOpen = true;

	/** @internal */
	constructor(session: Session, values: ValueOptions = {}) {
		this.engine = session.engine as LocalEngine;
		this.#session = session;
		this.#values = values;
	}

	async #startQuery(sql: string, parameters: Parameters | undefined, options: StatementOptions): Promise<Running> {
		await this.#flushStreams();
		return this.#start(sqlOf(sql), parameters, options);
	}

	async #start(sql: ByteString, parameters: Parameters | undefined, options: StatementOptions, input?: Data): Promise<Running> {
		if (!this.#isOpen) throw new DbError("ABORTED", "The connection is closed");
		checkParameters(sql, parameters);
		const { signal } = options;
		signal?.throwIfAborted();
		const session = this.#session;
		const settings = session.settings.clone();
		setAll(settings, options.settings);
		const context = new QueryContext(session, {
			queryId: options.queryId === undefined ? randomUuid() : encodeUtf8(options.queryId),
			settings,
			parameters: new Map([...session.parameters, ...parameterValues(parameters)]),
			...(input !== undefined && { input: piecesOf(input) }),
		});
		const abort = (): void => context.abort.abort(new DbError("QUERY_WAS_CANCELLED", "Query was cancelled"));
		signal?.addEventListener("abort", abort, { once: true });
		this.#running.add(context);
		const end = (): void => {
			signal?.removeEventListener("abort", abort);
			this.#running.delete(context);
		};
		try {
			return new Running(context, await executeQuery(sql, context), signal, end);
		} catch (error) {
			end();
			throw error;
		}
	}

	async #run<Value>(options: StatementOptions, run: () => Promise<Value>): Promise<Value> {
		try {
			return await run();
		} catch (error) {
			throw publicError(error, options.signal);
		}
	}

	/** Ends a statement whose rows nobody wants. */
	async #finish(running: Running): Promise<void> {
		this.#refuseEndless(running);
		if (running.result.insert) {
			const error = new DbError("INCORRECT_QUERY", "INSERT has no rows. Use insert(), or write them behind VALUES");
			running.result.insert.abort(error);
			running.close();
			throw error;
		}
		for await (const _ of running.chunks());
	}

	#refuseEndless(running: Running): void {
		const { rows, statement } = running.result;
		if (!(rows instanceof PlanRun) || rows.sources.length === 0 || hasLimit(statement)) return;
		running.close();
		const message =
			"The query reads a stream and does not end. Use stream() to get its rows as they come, or table(...) in SQL to read what is there";
		throw new DbError("BAD_ARGUMENTS", message);
	}

	/** Lets `table(…)` see what was inserted before. */
	async #flushStreams(): Promise<void> {
		const flushes: Promise<void>[] = [];
		for (const table of this.engine.catalog.loaded()) {
			const stream = table instanceof MaterializedViewTable ? table.inner : table;
			if (stream instanceof StreamTable && stream.isBehind) flushes.push(stream.flush());
		}
		if (flushes.length > 0) await Promise.all(flushes);
	}

	/**
	 * Runs a statement and gives all of its rows. In a query, `table(name)` reads what a stream has stored.
	 *
	 * @param parameters Values for what stands in the SQL as `{name:type}`.
	 * @example
	 * const { rows } = await db.query<{ id: number }>("SELECT id FROM table(users) WHERE name = {name:string}", { name: "Ada" });
	 */
	query(sql: string, parameters?: Parameters, options?: ObjectOptions): Promise<QueryResult<Record<string, unknown>>>;
	query(sql: string, parameters: Parameters | undefined, options: ArrayOptions): Promise<QueryResult<unknown[]>>;
	query<Row = QueryRow>(sql: string, parameters?: Parameters, options?: QueryOptions): Promise<QueryResult<Row>>;
	query<Row>(sql: string, parameters?: Parameters, options: QueryOptions = {}): Promise<QueryResult<Row>> {
		return this.#run(options, async () => {
			const running = await this.#startQuery(sql, parameters, options);
			const { header, insert } = running.result;
			const batches: Row[][] = [];
			if (insert) await this.#finish(running);
			this.#refuseEndless(running);
			const reader = new RowReader<Row>(header, { ...this.#values, ...options.values }, options.rowMode);
			for await (const chunk of running.chunks()) batches.push(reader.read(chunk));
			const rows = batches.length === 1 ? batches[0]! : batches.flat();
			return { columns: infoOf(header), rows, queryId: decodeUtf8(running.context.queryId) };
		});
	}

	/**
	 * Starts a query and gives its rows as they come. Rows that are added to a stream from now on are part of them.
	 *
	 * @param parameters Values for what stands in the SQL as `{name:type}`.
	 * @example
	 * for await (const { page, n } of await db.stream("SELECT page, count() AS n FROM clicks GROUP BY page EMIT ON UPDATE")) {
	 * 	console.log(page, n);
	 * }
	 */
	stream(sql: string, parameters?: Parameters, options?: ObjectOptions): Promise<RowStream<Record<string, unknown>>>;
	stream(sql: string, parameters: Parameters | undefined, options: ArrayOptions): Promise<RowStream<unknown[]>>;
	stream<Row = QueryRow>(sql: string, parameters?: Parameters, options?: QueryOptions): Promise<RowStream<Row>>;
	stream<Row>(sql: string, parameters?: Parameters, options: QueryOptions = {}): Promise<RowStream<Row>> {
		return this.#run(options, async () => {
			const running = await this.#startQuery(sql, parameters, options);
			if (running.result.insert) await this.#finish(running);
			return new RowStream(running, new RowReader<Row>(running.result.header, { ...this.#values, ...options.values }, options.rowMode));
		});
	}

	/**
	 * Runs statements one after the other, with semicolons in between.
	 *
	 * @example
	 * await db.exec("CREATE STREAM users (id int32, name string); CREATE STREAM clicks (page string)");
	 */
	exec(sql: string, options: StatementOptions = {}): Promise<void> {
		return this.#run(options, async () => {
			const text = sqlOf(sql);
			for (let at = skipBlank(text, 0); at < text.length; ) {
				const end = skipQuery(text, at);
				const statement = text.slice(at, end).replace(/;$/, "");
				if (statement.trim() !== "") {
					await this.#flushStreams();
					await this.#finish(await this.#start(statement, undefined, options));
				}
				at = skipBlank(text, end);
			}
		});
	}

	/**
	 * Adds rows to a stream or a table: objects with the names of the columns, or arrays. They are stored when the promise resolves.
	 *
	 * @example
	 * await db.insert("users", [{ id: 1, name: "Ada" }, { id: 2, name: "Grace" }]);
	 */
	insert(table: string, rows: Iterable<object> | AsyncIterable<object>, options: InsertOptions = {}): Promise<void> {
		return this.#run(options, async () => {
			checkRows(rows);
			const columns = options.columns ? ` (${options.columns.map((name) => backQuote(encodeUtf8(name))).join(", ")})` : "";
			const running = await this.#start(`INSERT INTO ${quoteTable(table)}${columns} FORMAT Native`, undefined, options);
			const insert = running.result.insert!;
			const writer = new RowWriter(insert, options.ignoreUnknown ?? false);
			try {
				if (Symbol.asyncIterator in rows) {
					for await (const row of rows) if (writer.add(row)) await writer.flush();
				} else if (Array.isArray(rows)) {
					// Validate the whole array before writing. Other iterables can be unbounded.
					for (const row of rows) writer.add(row);
				} else {
					for (const row of rows) if (writer.add(row)) await writer.flush();
				}
				options.signal?.throwIfAborted();
				await writer.flush();
				options.signal?.throwIfAborted();
				await insert.finish();
			} catch (error) {
				insert.abort(error);
				throw error;
			} finally {
				running.close();
			}
		});
	}

	/** Adds rows that are written in a format, such as the content of a CSV file. Columns that are not in it get their defaults. */
	insertFormat(table: string, format: string, data: Data, options: InsertOptions = {}): Promise<void> {
		return this.#run(options, async () => {
			const columns = options.columns ? ` (${options.columns.map((name) => backQuote(encodeUtf8(name))).join(", ")})` : "";
			const sql = `INSERT INTO ${quoteTable(table)}${columns} FORMAT ${backQuote(encodeUtf8(format))}`;
			const settings = { ...missingColumns, ...options.settings };
			(await this.#start(sql, undefined, { ...options, settings }, data)).close();
		});
	}

	/** Runs a query and gives its rows as bytes in a format, such as `JSONEachRow`, `CSVWithNames` or `Parquet`. */
	queryFormat(sql: string, format: string, parameters?: Parameters, options: StatementOptions = {}): Promise<FormattedStream> {
		return this.#run(options, async () => {
			const running = await this.#startQuery(sql, parameters, options);
			try {
				if (running.result.insert) await this.#finish(running);
				const settings = formatSettingsFrom(running.context.settings);
				await prepareOutput(format, settings);
				return new FormattedStream(running, createOutput(format, running.result.header, settings));
			} catch (error) {
				running.close();
				throw error;
			}
		});
	}

	/** Ends all statements of the connection that still run. */
	async close(): Promise<void> {
		this.#isOpen = false;
		for (const context of [...this.#running]) context.abort.abort(new ConnectionClosed());
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}
}
