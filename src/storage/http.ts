import { encodeUtf8 } from "../common/bstr.ts";
import { DbError, SystemError, toDbError } from "../common/errors.ts";
import { NetError } from "../common/remote-errors.ts";
import type { Settings } from "../common/settings.ts";
import { VERSION } from "../common/version.ts";
import type { PatientFetch, PatientInit } from "../connectors/patient-fetch.ts";

/** Requests to other servers, for the engine `URL`. */

/** What queries may do on the web. */
export interface WebAccess {
	readonly fetch: PatientFetch;
	/** Tells whether an address may be used; all may be if it is left out. */
	allows?(url: string): boolean;
	/** Bodies can be sent while they are made, which browsers cannot do. */
	readonly streamsBodies?: boolean;
}

export type HttpHeaders = readonly (readonly [name: string, value: string])[];

interface UrlParts {
	/** Without the name of a user. */
	readonly url: string;
	readonly path: string;
	readonly pathAndQuery: string;
	/** `name:password` */
	readonly user: string | undefined;
}

const decodePath = (path: string): string =>
	path.replace(/(%[0-9a-f]{2})+/gi, (codes) => {
		try {
			return decodeURIComponent(codes);
		} catch {
			return codes;
		}
	});

/** Writes a path as Proton sends it, where more letters are encoded than usual. */
const encodePath = (path: string): string =>
	encodeURI(decodePath(path)).replace(/[!*'()$,?#[\]]/g, (letter) => `%${letter.charCodeAt(0).toString(16).toUpperCase()}`);

/** Takes a URL apart. There may be patterns in it. */
export function urlParts(url: string): UrlParts {
	const [, scheme = "", authority, path = "", query = ""] = /^(?:([a-z][a-z0-9+.-]*):)?(?:\/\/([^/?#]*))?([^?#]*)(\?[^#]*)?/i.exec(url)!;
	const at = (authority ?? "").lastIndexOf("@");
	const encoded = encodePath(path);
	const host = (authority ?? "").slice(at + 1);
	const port = /:([^:\]]*)$/.exec(host)?.[1];
	if (port && !(/^\d+$/.test(port) && Number(port) < 65536)) {
		throw new SystemError(0, `Bad URI syntax: bad or invalid port number: ${port}`);
	}
	return {
		url: scheme ? `${scheme}:${authority === undefined ? "" : `//${host}`}${encoded}${query}` : url,
		path: decodePath(path),
		pathAndQuery: (encoded || "/") + query,
		user: at < 0 ? undefined : authority!.slice(0, at),
	};
}

/** Throws if an address must not be used. */
export function checkUrl(web: WebAccess | undefined, url: string): WebAccess {
	if (web && (web.allows?.(url) ?? true)) return web;
	throw new DbError("UNACCEPTABLE_URL", `URL "${url}" is not allowed in configuration file, see <remote_url_allow_hosts>`);
}

/** An answer that tells of a failure. */
export class HttpError extends DbError {
	readonly status: number;

	constructor(url: string, { status, statusText }: Response, body: Uint8Array) {
		const text = Array.from(body, (byte) => String.fromCharCode(byte)).join("");
		super(
			status === 429 ? "RECEIVED_ERROR_TOO_MANY_REQUESTS" : "RECEIVED_ERROR_FROM_REMOTE_IO_SERVER",
			`Received error from remote server ${url}. HTTP status code: ${status} '${statusText}', body length: ${body.length} bytes, body: '${text}'`,
		);
		this.status = status;
	}

	override display(): string {
		return super.display().replace("DB::Exception", "DB::HTTPException");
	}
}

const fine = new Set([200, 201, 202, 204, 206]);
const redirects = new Set([301, 302, 303, 307]);
/** Trying again does not help with these. */
const final = new Set([400, 401, 403, 404, 405, 501]);

const systemErrors: Readonly<Record<string, readonly [number: number, text: string]>> = {
	ECONNREFUSED: [111, "Connection refused"],
	ECONNRESET: [104, "Connection reset by peer"],
	UND_ERR_SOCKET: [0, "Malformed message: Unexpected EOF"],
	EPIPE: [32, "I/O error: Broken pipe"],
	ENETUNREACH: [101, "Net Exception: Network is unreachable"],
	EHOSTUNREACH: [113, "No route to host"],
	ETIMEDOUT: [110, "Timeout"],
	HPE_INVALID_CONSTANT: [0, "No message received"],
	ERR_SSL_WRONG_VERSION_NUMBER: [0, "SSL Exception: error:0A00010B:SSL routines::wrong version number"],
	ERR_SSL_PACKET_LENGTH_TOO_LONG: [0, "SSL Exception: error:0A0000C6:SSL routines::packet length too long"],
	ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED: [0, "SSL Exception: error:0A00045C:SSL routines::tlsv13 alert certificate required"],
};

const certificateErrors =
	/^(UNABLE_TO_|CERT_(?!ALTNAME)|SELF_SIGNED|DEPTH_ZERO|INVALID_(CA|PURPOSE)|PATH_LENGTH|HOSTNAME_MISMATCH|ERROR_IN_|CRL_)/;

/** What Chromium, Firefox and Safari say when there is no answer. The reason is only in their console. */
const browserErrors = /^(Failed to fetch|NetworkError when attempting|Load failed)/;

/** Says in the words of the server why there was no answer. */
export function networkError(error: unknown, url: string): DbError {
	if (error instanceof DbError) return error;
	const cause = (error as { cause?: { code?: string; errors?: { code?: string }[] } }).cause;
	const code = cause?.code ?? cause?.errors?.[0]?.code ?? "";
	if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
		return new NetError("DNS_ERROR", `Not found address of host: ${new URL(url).hostname}`, { cause: error });
	}
	if (certificateErrors.test(code)) {
		return new SystemError(0, "SSL Exception: error:0A000086:SSL routines::certificate verify failed", { cause: error });
	}
	if (code === "UND_ERR_CONNECT_TIMEOUT") {
		const { hostname, port, protocol } = new URL(url);
		const address = /attempted address(?:es)?: ([^,)]+)/.exec(String((cause as Error).message))?.[1];
		const own = `${hostname}:${port || (protocol === "https:" ? 443 : 80)}`;
		return new SystemError(0, `Timeout: connect timed out: ${address ?? own}`, { cause: error });
	}
	if (error instanceof TypeError && browserErrors.test(error.message)) {
		const text = `${error.message}: no answer from ${new URL(url).origin} that this page may read. The server has to allow it (CORS), and a Content-Security-Policy has to name it in connect-src`;
		return new SystemError(0, text, { cause: error });
	}
	const [number, text] = systemErrors[code] ?? [0, (error as Error).name === "TimeoutError" ? "Timeout" : String((error as Error).message)];
	return new SystemError(number, text, { cause: error });
}

const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function limited<Value>(run: Promise<Value>, seconds: number, onTimeout: () => void): Promise<Value> {
	if (seconds <= 0) return run;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(new SystemError(0, "Timeout"));
			onTimeout();
		}, seconds * 1000);
	});
	try {
		return await Promise.race([run, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

const userAgent = `Timeplus/${VERSION}`;

function headersFor(own: HttpHeaders, user: string | undefined): Headers {
	const headers = new Headers({ "Accept-Encoding": "identity", "User-Agent": userAgent });
	for (const [name, value] of own) headers.set(name, value);
	if (user?.includes(":")) headers.set("Authorization", `Basic ${btoa(encodeUtf8(user))}`);
	return headers;
}

export interface DownloadOptions {
	readonly web: WebAccess | undefined;
	readonly headers?: HttpHeaders;
	readonly settings: Settings;
	/** A file that is not there is taken for an empty one. */
	readonly skipsMissing?: boolean;
	/** Sent with `POST`; without it the request is a `GET`. */
	readonly body?: Uint8Array;
}

/** The body of an answer. Asks again when the connection fails, and goes on from where it was. */
export class Download implements AsyncIterable<Uint8Array> {
	readonly #given: string;
	readonly #options: DownloadOptions;
	readonly #user: string | undefined;
	#url: string;
	#redirects = 0;
	#position = 0;
	#first: Uint8Array | undefined;
	#reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	#isMissing = false;
	#follows = false;
	#abort = new AbortController();

	constructor(url: string, options: DownloadOptions) {
		this.#given = url;
		const { url: plain, user } = urlParts(url);
		this.#url = plain;
		this.#user = user;
		this.#options = options;
	}

	/** Makes the request and reads the first bytes, so that all errors of the start come now. */
	async open(): Promise<this> {
		this.#first ??= (await this.#next()) ?? new Uint8Array();
		return this;
	}

	/** Known after {@link open}. */
	get isEmpty(): boolean {
		return this.#first?.length === 0;
	}

	async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array, void> {
		try {
			if (this.#first?.length) yield this.#first;
			if (this.isEmpty) return;
			for (let bytes = await this.#next(); bytes; bytes = await this.#next()) yield bytes;
		} finally {
			this.cancel();
		}
	}

	cancel(): void {
		this.#reader?.cancel().catch(() => {});
		this.#reader = undefined;
	}

	/** The next bytes; nothing at the end. */
	async #next(): Promise<Uint8Array | undefined> {
		const { settings } = this.#options;
		const tries = settings.number("http_max_tries");
		let [wait, longest] = [settings.number("http_retry_initial_backoff_ms"), settings.number("http_retry_max_backoff_ms")];
		if (tries <= 0 || wait <= 0 || wait >= longest) {
			throw new DbError(
				"BAD_ARGUMENTS",
				`Invalid setting for http backoff, must be http_max_tries >= 1 (current is ${tries}) and 0 < http_retry_initial_backoff_ms < settings.http_retry_max_backoff_ms (now 0 < ${wait} < ${longest})`,
			);
		}
		for (let attempt = 1; ; attempt++) {
			try {
				return await this.#read();
			} catch (error) {
				this.cancel();
				const known = networkError(error, this.#url);
				const isFinal =
					known instanceof HttpError ? final.has(known.status) : !(known instanceof SystemError || known.codeName === "DNS_ERROR");
				if (attempt >= tries || isFinal) throw known;
				await pause(wait);
				wait = Math.min(wait * 2, longest);
			}
		}
	}

	async #read(): Promise<Uint8Array | undefined> {
		if (this.#isMissing) return undefined;
		this.#reader ??= await this.#request();
		if (!this.#reader) {
			this.#isMissing = true;
			return undefined;
		}
		for (;;) {
			const { value, done } = await this.#limited(this.#reader.read());
			if (done) return undefined;
			this.#position += value.length;
			if (value.length > 0) return value;
		}
	}

	#limited<Value>(run: Promise<Value>): Promise<Value> {
		return limited(run, this.#options.settings.number("http_receive_timeout"), () => this.#abort.abort());
	}

	async #request(): Promise<ReadableStreamDefaultReader<Uint8Array> | undefined> {
		const { settings, skipsMissing } = this.#options;
		const most = settings.number("max_http_get_redirects");
		for (;;) {
			const response = await this.#fetch();
			const { status } = response;
			// Browsers do not say where they are sent, but they can go there themselves.
			this.#follows = response.type === "opaqueredirect";
			if (!this.#follows && !redirects.has(status)) {
				if (!fine.has(status)) {
					if (skipsMissing && status === 404) return undefined;
					throw new HttpError(encodeUtf8(this.#url), response, new Uint8Array(await response.arrayBuffer()));
				}
				if (this.#position > 0 && status !== 206) {
					const reason = `Cannot read with range: [${this.#position}, -] (response status: ${status}, reason: ${response.statusText})`;
					throw new DbError("HTTP_RANGE_NOT_SATISFIABLE", reason);
				}
				return response.body?.getReader();
			}
			this.#redirects++;
			if (this.#redirects > most) {
				throw new DbError(
					"TOO_MANY_REDIRECTS",
					`Too many redirects while trying to access ${this.#given}. You can ${most ? "increase the allowed maximum number of" : "allow"} redirects by changing the setting 'max_http_get_redirects'. Example: \`SET max_http_get_redirects = 10\`. Redirects are restricted to prevent possible attack when a malicious server redirects to an internal resource, bypassing the authentication or firewall.`,
				);
			}
			await response.body?.cancel();
			const location = response.headers.get("Location");
			if (location) this.#url = new URL(location, this.#url).href;
		}
	}

	#fetch(): Promise<Response> {
		const { web, headers = [], body } = this.#options;
		checkUrl(web, this.#url);
		if (!/^https?:\/\//i.test(this.#url)) throw new DbError("UNSUPPORTED_URI_SCHEME", `Unsupported scheme in URI '${this.#url}'`);
		const own = headersFor(headers, this.#user);
		if (this.#position > 0) own.set("Range", `bytes=${this.#position}-`);
		this.#abort = new AbortController();
		return this.#limited(
			web!.fetch(this.#url, {
				...(body && { method: "POST", body: body as Uint8Array<ArrayBuffer> }),
				headers: own,
				connectTimeout: this.#options.settings.number("http_connection_timeout") * 1000,
				redirect: this.#follows ? "follow" : "manual",
				signal: this.#abort.signal,
			}),
		);
	}
}

/** Asks when the data at an address were changed, in seconds since 1970. Nothing if the server does not tell. */
export async function lastChange(url: string, options: DownloadOptions): Promise<number | undefined> {
	const { url: plain, user } = urlParts(url);
	const { settings, headers = [] } = options;
	const abort = new AbortController();
	try {
		const answer = checkUrl(options.web, plain).fetch(plain, {
			method: "HEAD",
			headers: headersFor(headers, user),
			connectTimeout: settings.number("http_connection_timeout") * 1000,
			signal: abort.signal,
		});
		const response = await limited(answer, settings.number("http_receive_timeout"), () => abort.abort());
		const time = Date.parse(response.headers.get("Last-Modified") ?? "");
		return response.ok && !Number.isNaN(time) ? time / 1000 : undefined;
	} catch {
		return undefined;
	}
}

/** The first of several addresses that works. `skipsMissing` counts for the last one only. */
export async function firstAvailable(urls: readonly string[], options: DownloadOptions): Promise<Download> {
	let first: DbError | undefined;
	for (const [i, url] of urls.entries()) {
		try {
			return await new Download(url, { ...options, skipsMissing: options.skipsMissing === true && i === urls.length - 1 }).open();
		} catch (error) {
			first ??= toDbError(error);
			if (urls.length === 1) throw first;
		}
	}
	throw new DbError("NETWORK_ERROR", `All uri (${urls.length}) options are unreachable: ${first?.display()} (version ${VERSION})`);
}

export interface UploadOptions {
	readonly web: WebAccess | undefined;
	readonly method: string;
	readonly contentType: string;
	readonly contentEncoding: string;
	readonly settings: Settings;
}

export interface SendOptions {
	readonly web: WebAccess | undefined;
	readonly method: string;
	readonly headers: Headers;
	/** The length of the body is not told before, if the engine can do that. */
	readonly isChunked: boolean;
	/** Seconds to wait for a connection, and for the answer. */
	readonly connectTimeout: number;
	readonly timeout: number;
}

/** Sends a body that is there as a whole. Gives that of the answer. */
export async function send(url: string, body: Uint8Array, options: SendOptions): Promise<Uint8Array> {
	const web = checkUrl(options.web, url);
	if (!/^https?:\/\//i.test(url)) throw new DbError("UNSUPPORTED_URI_SCHEME", `Unsupported scheme in URI '${url}'`);
	const { method, headers, isChunked, connectTimeout, timeout } = options;
	const { url: to, pathAndQuery } = urlParts(url);
	const bytes = body as Uint8Array<ArrayBuffer>;
	const abort = new AbortController();
	const request = async (): Promise<Uint8Array> => {
		const response = await web.fetch(to, {
			method,
			headers,
			body: isChunked && web.streamsBodies ? new Blob([bytes]).stream() : bytes,
			redirect: "manual",
			signal: abort.signal,
			duplex: "half",
			connectTimeout: connectTimeout * 1000,
		} as PatientInit);
		const answer = new Uint8Array(await response.arrayBuffer());
		if (!fine.has(response.status)) throw new HttpError(encodeUtf8(pathAndQuery), response, answer);
		return answer;
	};
	try {
		return await limited(request(), timeout, () => abort.abort());
	} catch (error) {
		throw networkError(error, url);
	}
}

/** Sends what is written to it as the body of one request. */
export class Upload {
	readonly #url: string;
	readonly #options: UploadOptions;
	readonly #abort = new AbortController();
	/** What waits to be sent if bodies cannot be streamed. */
	readonly #parts: Uint8Array[] = [];
	#body: WritableStreamDefaultWriter<Uint8Array> | undefined;
	#answer: Promise<Response> | undefined;
	/** The answer has come, or there will be none. */
	#ended: Promise<boolean> | undefined;
	#isChecked = false;

	constructor(url: string, options: UploadOptions) {
		const web = checkUrl(options.web, url);
		if (!/^https?:\/\//i.test(url)) throw new DbError("UNSUPPORTED_URI_SCHEME", `Unsupported scheme in URI '${url}'`);
		this.#url = url;
		this.#options = options;
		if (!web.streamsBodies) return;
		const pipe = new TransformStream<Uint8Array, Uint8Array>();
		this.#body = pipe.writable.getWriter();
		this.#answer = this.#send(pipe.readable);
		this.#ended = this.#answer.then(
			() => true,
			() => true,
		);
	}

	#send(body: ReadableStream<Uint8Array> | Blob): Promise<Response> {
		const { web, method, contentType, contentEncoding, settings } = this.#options;
		const headers = new Headers({ "Content-Type": contentType, "User-Agent": userAgent });
		if (contentEncoding) headers.set("Content-Encoding", contentEncoding);
		const connectTimeout = settings.number("http_connection_timeout") * 1000;
		const request = { method, headers, body, redirect: "manual", signal: this.#abort.signal, duplex: "half", connectTimeout } as const;
		return web!.fetch(urlParts(this.#url).url, request);
	}

	async write(bytes: Uint8Array): Promise<void> {
		if (!this.#body) this.#parts.push(bytes.slice());
		else {
			// Nobody takes the bytes any more after the answer.
			const written = this.#body.write(bytes).then(
				() => false,
				() => true,
			);
			if (await this.#limited(Promise.race([written, this.#ended!]), "http_send_timeout")) await this.#check();
		}
	}

	async finish(): Promise<void> {
		if (this.#body) this.#body.close().catch(() => {});
		else this.#answer = this.#send(new Blob(this.#parts as Uint8Array<ArrayBuffer>[]));
		await this.#check();
	}

	#limited<Value>(run: Promise<Value>, setting: string): Promise<Value> {
		return limited(run, this.#options.settings.number(setting), () => this.#abort.abort());
	}

	async #check(): Promise<void> {
		if (this.#isChecked) return;
		this.#isChecked = true;
		let response: Response;
		try {
			response = await this.#limited(this.#answer!, "http_receive_timeout");
		} catch (error) {
			throw networkError(error, this.#url);
		}
		const body = new Uint8Array(await response.arrayBuffer());
		if (!fine.has(response.status)) throw new HttpError(encodeUtf8(urlParts(this.#url).pathAndQuery), response, body);
	}

	abort(): void {
		this.#body?.abort().catch(() => {});
		this.#abort.abort();
	}
}
