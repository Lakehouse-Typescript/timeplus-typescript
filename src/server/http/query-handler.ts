import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import {
	BlockCompressor,
	BlockDecompressor,
	type ByteTransform,
	chooseCompressionMethod,
	chooseHttpCompressionMethod,
	decompressStream,
	joinBytes,
} from "../../common/compression/index.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import type { Settings } from "../../common/settings.ts";
import { randomUuid } from "../../common/uuid.ts";
import { readBlocks } from "../../formats/index.ts";
import { QueryContext, type Session } from "../../interpreter/context.ts";
import { executeQuery, type QueryResult } from "../../interpreter/execute.ts";
import { inputParams } from "../../interpreter/input-params.ts";
import { formatSettingsFrom } from "../../serialization/index.ts";
import { parseType } from "../../types/index.ts";
import type { PortMode } from "../core.ts";
import { errorText } from "../error-text.ts";
import { ExternalTables } from "../external-tables.ts";
import { outputOf, writeRows } from "../run-rows.ts";
import type { HttpExchange } from "./exchange.ts";
import { Form, partText, readParts } from "./form.ts";
import { logInOverHttp } from "./log-in.ts";
import { ResultOutput } from "./output.ts";
import type { HttpRequest } from "./request.ts";
import { statusOfError } from "./status.ts";

/** Answers requests that carry a query. */

/** Everything smaller leaves the server at once, so it makes no sense to ask for less. */
const USUAL_BUFFER = 1 << 20;

/** Parameters that say how to answer and are no settings. */
const ownParameters: ReadonlySet<string> = new Set([
	"",
	"compress",
	"decompress",
	"user",
	"password",
	"quota_key",
	"query_id",
	"stacktrace",
	"buffer_size",
	"wait_end_of_query",
	"session_id",
	"session_timeout",
	"session_check",
	"database",
	"default_format",
]);
/** Endings of parameters that describe the tables in the body. */
const tableParameter = /_(format|types|structure)$/;

/** Where the text of the query comes from. */
export interface QuerySource {
	/** Takes a parameter of the request for a query parameter or for a part of the query; false if it is a setting. */
	takeParameter(name: string, value: string, query: RequestedQuery): boolean;
	/** The query, without what is in the body. */
	text(form: Form): string;
	/** The body goes on where the text ends. */
	readonly readsBody: boolean;
	/** Adds parameters that stand elsewhere in the request. */
	addParameters?(request: HttpRequest, query: RequestedQuery): void;
}

/** What the parameters of a request add up to. */
export interface RequestedQuery {
	readonly parameters: Map<string, string>;
	timeStart?: string;
	timeEnd?: string;
}

/** The query is in a parameter and goes on in the body. */
export class DynamicQuery implements QuerySource {
	readonly readsBody = true;
	readonly #name: string;

	constructor(name = "query") {
		this.#name = name;
	}

	takeParameter(name: string, value: string, query: RequestedQuery): boolean {
		if (name === this.#name) return true;
		if (name.startsWith("param_")) {
			const own = name.slice("param_".length);
			if (!query.parameters.has(own)) query.parameters.set(own, value);
		} else if (name === "time_start") query.timeStart = value;
		else if (name === "time_end") query.timeEnd = value;
		else return false;
		return true;
	}

	text(form: Form): string {
		return [...form].flatMap(([name, value]) => (name === this.#name ? [value] : [])).join("");
	}
}

export const isMultipart = ({ headers }: HttpRequest): boolean => headers.first("content-type").startsWith("multipart/form-data");

export function formOf(request: HttpRequest, settings: Settings): Form {
	return new Form(request.query, {
		fields: settings.number("http_max_fields"),
		nameSize: settings.number("http_max_field_name_size"),
		valueSize: settings.number("http_max_field_value_size"),
	});
}

function timeoutOf(form: Form, option: (key: string) => string | undefined): number {
	const given = form.get("session_timeout");
	if (given === undefined) return Number(option("default_session_timeout") ?? 60);
	if (!/^\+?\d+$/.test(given)) throw new DbError("INVALID_SESSION_TIMEOUT", `Invalid session timeout: '${given}'`);
	const most = Number(option("max_session_timeout") ?? 3600);
	if (Number(given) <= most) return Number(given);
	throw new DbError(
		"INVALID_SESSION_TIMEOUT",
		`Session timeout '${given}' is larger than max_session_timeout: ${most}. Maximum session timeout could be modified in configuration file.`,
	);
}

/** One query that came over HTTP. */
export class HttpQuery {
	readonly #exchange: HttpExchange;
	readonly #source: QuerySource;
	readonly #mode: PortMode;
	#context: QueryContext | undefined;
	#output: ResultOutput | undefined;
	/** Pages from anywhere may read the answer. */
	#allowsOrigins = false;
	readonly #releases: (() => void)[] = [];

	constructor(exchange: HttpExchange, source: QuerySource, mode: PortMode) {
		this.#exchange = exchange;
		this.#source = source;
		this.#mode = mode;
	}

	async run(): Promise<void> {
		const { request, response, core } = this.#exchange;
		response.set("Content-Type", "text/plain; charset=UTF-8").set("x-timeplus-server-display-name", core.displayName).useChunks();
		response.beforeHeader = () => this.#closeHeader();
		response.summary = () => progressText(undefined);
		try {
			const form = formOf(request, core.engine.settings);
			if (request.method === "POST" && !request.hasSize) {
				throw new DbError(
					"HTTP_LENGTH_REQUIRED",
					"The Transfer-Encoding is not chunked and there is no Content-Length header for POST request",
				);
			}
			await this.#process(form);
		} catch (error) {
			await this.#fail(toDbError(error));
		} finally {
			for (const release of this.#releases.reverse()) release();
		}
	}

	/** Makes the session of the request, which can be an old one. */
	async #openSession(form: Form): Promise<Session> {
		const { request, core, sessions } = this.#exchange;
		const session = await logInOverHttp(core, request, form);
		const id = form.get("session_id");
		if (id === undefined) {
			core.passingSessions.add(session);
			return session;
		}
		const named = sessions.take(
			id,
			session,
			timeoutOf(form, (key) => core.option(key)),
			form.get("session_check") === "1",
		);
		this.#releases.push(named.release);
		return named.session;
	}

	async #process(form: Form): Promise<void> {
		const { request, response, core } = this.#exchange;
		const session = await this.#openSession(form);
		const settings = session.settings.clone();
		this.#output = this.#openOutput(form, settings);
		if (request.method === "GET" && settings.number("readonly") === 0) settings.set("readonly", "2");
		const query: RequestedQuery = { parameters: new Map(session.parameters) };
		const passed: [string, string][] = [];
		const hasTables = isMultipart(request);
		for (const [name, value] of form) {
			if (ownParameters.has(name) || (hasTables && tableParameter.test(name))) continue;
			if (!this.#source.takeParameter(name, value, query)) passed.push([name, value]);
		}
		const { headers } = request;
		this.#useDatabase(session, headers.first("x-timeplus-database", "x-proton-database") || (form.get("database") ?? ""));
		const format = headers.first("x-timeplus-format", "x-proton-format") || form.get("default_format");
		for (const [name, value] of passed) core.engine.access?.checkSetting?.(settings, name, value);
		for (const [name, value] of passed) settings.set(name, value);
		if (this.#mode.isSnapshot) settings.set("query_mode", "snapshot");
		if (this.#mode.isClickhouseCompatible) settings.set("is_clickhouse_compatible", "1");

		const id = form.get("query_id") || headers.first("x-timeplus-query-id", "x-proton-query-id") || randomUuid();
		const { text, rest } = hasTables ? { text: "", rest: undefined } : await this.#readBody(form, settings);
		this.#source.addParameters?.(request, query);
		const context = new QueryContext(session, {
			queryId: id,
			settings,
			parameters: query.parameters,
			...(rest && { input: rest }),
			timeRange: { ...(query.timeStart && { start: query.timeStart }), ...(query.timeEnd && { end: query.timeEnd }) },
		});
		const full = hasTables ? await this.#readForm(form, context, query) : text;
		if (headers.get("origin")) {
			const isConfigured = core.addOriginHeaders((name, value) => response.set(name, value));
			if (!isConfigured && settings.bool("add_http_cors_header")) this.#allowsOrigins = true;
		}
		this.#context = context;
		await this.#execute(full, context, format || "TabSeparated");
		await this.#output.end();
	}

	#useDatabase(session: Session, name: string): void {
		if (name === "") return;
		const before = session.currentDatabase;
		session.engine.catalog.getDatabase(name);
		session.currentDatabase = name;
		this.#releases.push(() => {
			if (session.currentDatabase === name) session.currentDatabase = before;
		});
	}

	#openOutput(form: Form, settings: Settings): ResultOutput {
		const { request, response } = this.#exchange;
		const accepted = request.headers.first("accept-encoding");
		const compresses = form.flag("enable_http_compression", settings.bool("enable_http_compression"));
		const bufferSize = Math.max(form.number("buffer_size", USUAL_BUFFER), USUAL_BUFFER);
		return new ResultOutput(response, {
			method: compresses && accepted ? chooseHttpCompressionMethod(accepted) : "none",
			level: form.number("http_zlib_compression_level", settings.number("http_zlib_compression_level")),
			blocks: form.flag("compress") ? new BlockCompressor() : undefined,
			holdBack: form.flag("wait_end_of_query") ? Number.POSITIVE_INFINITY : bufferSize > USUAL_BUFFER ? bufferSize : 0,
		});
	}

	/** The body with all of its compression taken off. */
	#content(form: Form, settings: Settings): AsyncIterable<Uint8Array> {
		const { headers, body } = this.#exchange.request;
		const method = chooseCompressionMethod("", headers.first("content-encoding"));
		const plain = method === "none" ? body : decompressStream(method, body, { windowLogMax: settings.number("zstd_window_log_max") });
		if (!form.flag("decompress")) return plain;
		const skipChecksum = settings.bool("http_native_compression_disable_checksumming_on_decompress");
		return through(new BlockDecompressor({ skipChecksum }), plain);
	}

	/** Reads as much of the body as can belong to the text of the query. The rest is data. */
	async #readBody(form: Form, settings: Settings): Promise<{ text: string; rest: AsyncIterable<Uint8Array> | undefined }> {
		const start = this.#source.text(form);
		if (!this.#source.readsBody || this.#exchange.request.method !== "POST") return { text: start, rest: undefined };
		const most = settings.number("max_query_size") + 1;
		const content = this.#content(form, settings)[Symbol.asyncIterator]();
		const pieces: Uint8Array[] = start === "" ? [] : [stringToBytes(`${start}\n`)];
		let size = 0;
		let isWhole = false;
		while (size < most) {
			const { value, done } = await content.next();
			if (done) {
				isWhole = true;
				break;
			}
			pieces.push(value);
			size += value.length;
		}
		return { text: bytesToString(joinBytes(pieces)), rest: isWhole ? none() : { [Symbol.asyncIterator]: () => content } };
	}

	/** Reads a body with parts: tables, and more parameters. */
	async #readForm(form: Form, context: QueryContext, query: RequestedQuery): Promise<string> {
		const { request } = this.#exchange;
		const tables = new ExternalTables(context);
		this.#releases.push(() => tables.clear());
		const { settings } = context;
		const parameters = query.parameters;
		for await (const part of readParts(request.body, request.headers.first("content-type"))) {
			if (part.fileName === undefined) {
				const value = await partText(part, settings.number("http_max_field_value_size"));
				form.add(part.name, value);
				this.#source.takeParameter(part.name, value, { ...query, parameters });
				continue;
			}
			const name = part.name || "_data";
			const header = headerOfTable(form, name);
			const format = form.get(`${name}_format`) ?? "TabSeparated";
			tables.add(name, header);
			const limit = settings.number("http_max_multipart_form_data_size");
			const input = readBlocks(format, header, limited(part.content, limit), formatSettingsFrom(settings), inputParams(context));
			for await (const { block } of input) await tables.write(name, block);
		}
		return this.#source.text(form);
	}

	/** Fields that say which query this is. They are there as soon as the query was looked at. */
	#announce(format?: { name: string; contentType: string }): void {
		const { response } = this.#exchange;
		const context = this.#context;
		if (response.hasStarted) return;
		if (context) {
			response.set("x-timeplus-query-id", context.queryId);
			if (format) response.set("Content-Type", format.contentType).set("x-timeplus-format", format.name);
			response.set("x-timeplus-timezone", context.timeZone);
		}
	}

	/** Fields that come last. */
	#closeHeader(): void {
		const { response } = this.#exchange;
		if (this.#allowsOrigins) response.set("Access-Control-Allow-Origin", "*");
		response.announceKeepAlive();
		if (this.#output?.encoding) response.set("Content-Encoding", this.#output.encoding);
	}

	async #execute(text: string, context: QueryContext, defaultFormat: string): Promise<void> {
		const { response } = this.#exchange;
		const { settings } = context;
		const showsProgress = settings.bool("send_progress_in_http_headers");
		if (showsProgress) response.summary = () => progressText(context);
		const isReadOnly = settings.number("readonly") > 0;
		const stops = isReadOnly && settings.bool("cancel_http_readonly_queries_on_client_close");
		this.#watch(context, () => stops || context.counters.get("StreamingSelectQuery") > 0);
		const result = await executeQuery(text, context);
		if (result.insert) await result.insert.finish();
		if (!result.rows) {
			this.#announce();
			return;
		}
		await this.#sendRows(result, context, defaultFormat, showsProgress);
	}

	/** Ends the query if the client goes away. One that has sent all it wants to say can still listen. */
	#watch(context: QueryContext, stopsAtOnce: () => boolean): void {
		const stop = this.#exchange.onGone((isClosed) => {
			if (isClosed || stopsAtOnce()) context.abort.abort(new DbError("ABORTED", "Client has dropped the connection, cancel the query."));
		});
		this.#releases.push(stop);
	}

	async #sendRows(result: QueryResult, context: QueryContext, defaultFormat: string, showsProgress: boolean): Promise<void> {
		const { response } = this.#exchange;
		const { settings } = context;
		const sent = this.#output!;
		const { name, output } = outputOf(result, context, defaultFormat);
		this.#announce({ name, contentType: output.contentType });
		let last = 0;
		const timer = showsProgress
			? setInterval(
					() => {
						const { readRows, writtenRows } = context.progress;
						if (readRows + writtenRows === last) return;
						last = readRows + writtenRows;
						response.addProgress("x-timeplus-progress", progressText(context));
					},
					Math.max(1, settings.number("http_headers_progress_interval_ms")),
				)
			: undefined;
		try {
			await writeRows(result, context, output, (bytes) => sent.write(bytes));
		} catch (error) {
			if (!output.showsExceptions || !settings.bool("http_write_exception_in_output_format") || context.cancelled) throw error;
			output.setException(errorText(toDbError(error)));
			output.finish();
			await sent.write(output.take());
		} finally {
			clearInterval(timer);
		}
	}

	async #fail(error: DbError): Promise<void> {
		const { request, response, core } = this.#exchange;
		core.engine.log("error", "HTTPHandler", errorText(error));
		const message = stringToBytes(`${errorText(error)}\n`);
		if (!response.hasStarted) {
			this.#announce();
			response.set("x-timeplus-exception-code", String(error.code));
			if (error.codeName === "REQUIRED_PASSWORD") response.set("WWW-Authenticate", 'Basic realm="Timeplusd server HTTP API"');
			response.status = statusOfError(error);
		}
		// The rest of the body stands in front of the next request.
		if (request.wantsContinue && !request.body.isDone && error.codeName !== "HTTP_LENGTH_REQUIRED") response.keepAlive = false;
		if (!this.#output) {
			response.end(message);
			return;
		}
		this.#output.discard();
		await this.#output.write(message);
		await this.#output.end();
	}
}

async function* none(): AsyncGenerator<Uint8Array, void> {}

async function* through(transform: ByteTransform, source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array, void> {
	for await (const chunk of source) {
		const bytes = transform.push(chunk);
		if (bytes.length > 0) yield bytes;
	}
	const rest = transform.finish();
	if (rest.length > 0) yield rest;
}

async function* limited(source: AsyncIterable<Uint8Array>, limit: number): AsyncGenerator<Uint8Array, void> {
	let size = 0;
	for await (const bytes of source) {
		size += bytes.length;
		if (limit > 0 && size > limit) {
			throw new DbError(
				"LIMIT_EXCEEDED",
				`Limit for LimitReadBuffer exceeded: the maximum size of multipart/form-data. This limit can be tuned by 'http_max_multipart_form_data_size' setting`,
			);
		}
		yield bytes;
	}
}

/** The columns of a table in the body, from `t_structure` or `t_types`. */
function headerOfTable(form: Form, name: string) {
	const [structure, typeNames] = [form.get(`${name}_structure`), form.get(`${name}_types`)];
	const words = (text: string): string[] => text.split(/[ ,]+/).filter((word) => word !== "");
	if (structure !== undefined) {
		const all = words(structure);
		if (all.length % 2 !== 0) throw new DbError("BAD_ARGUMENTS", `Odd number of attributes in section structure: ${all.length}`);
		return all.flatMap((column, i) => (i % 2 === 0 ? [{ name: column, type: parseType(all[i + 1]!) }] : []));
	}
	if (typeNames !== undefined) return words(typeNames).map((type, i) => ({ name: `_${i + 1}`, type: parseType(type) }));
	throw new DbError(
		"BAD_ARGUMENTS",
		`Neither structure nor types have not been provided for external table ${name}. Use fields ${name}_structure or ${name}_types to do so.`,
	);
}

/** How far a query is, as the header fields have it. Proton counts the rows of an INSERT as read and never as written. */
export function progressText(context: QueryContext | undefined): string {
	const { readRows = 0, readBytes = 0, writtenRows = 0, writtenBytes = 0, totalRowsToRead = 0 } = context?.progress ?? {};
	const [rows, bytes] = readRows > 0 ? [readRows, readBytes] : [writtenRows, writtenBytes];
	return `{"read_rows":"${rows}","read_bytes":"${bytes}","written_rows":"0","written_bytes":"0","total_rows_to_read":"${totalRowsToRead}"}`;
}
