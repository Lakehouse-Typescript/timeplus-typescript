import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { type Address, type Connection, ConnectionError, type Host, type TlsOptions } from "../host.ts";
import { sleep } from "../timing.ts";
import { NatsKey } from "./credentials.ts";
import { NatsError } from "./errors.ts";
import { statusOf } from "./headers.ts";

/** A connection to servers of NATS that comes back when it breaks. */

export interface NatsMessage {
	readonly subject: string;
	/** Where an answer goes, or an empty text. */
	readonly reply: string;
	readonly headers?: Uint8Array | undefined;
	readonly payload: Uint8Array;
}

export interface NatsOptions {
	readonly host: Host;
	readonly url: string;
	readonly tls?: TlsOptions | undefined;
	readonly user?: string | undefined;
	readonly password?: string | undefined;
	readonly token?: string | undefined;
	/** A token for the key {@link seed}. */
	readonly jwt?: string | undefined;
	readonly seed?: string | undefined;
	/** How often a server is tried again. */
	readonly mostReconnects: number;
	/** Milliseconds between two tries. */
	readonly reconnectWait: number;
	/** Nobody waits for the connection any more. */
	readonly isStopped?: () => boolean;
	readonly log: (level: "warning" | "information", message: string) => void;
}

interface Server extends Address {
	readonly user?: string | undefined;
	readonly password?: string | undefined;
	failures: number;
}

/** What a server says about itself. */
interface ServerInfo {
	readonly nonce?: string;
	readonly headers?: boolean;
	readonly max_payload?: number;
	readonly tls_required?: boolean;
	readonly tls_available?: boolean;
	readonly connect_urls?: readonly string[];
}

export interface PublishOptions {
	readonly reply?: string;
	readonly headers?: Uint8Array | undefined;
}

const connectTimeout = 2000;
const pingInterval = 120_000;
const mostPending = 8 << 20;
const LF = 10;
const noBytes = new Uint8Array();

const randomName = (): string => {
	const letters = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
	return Array.from(crypto.getRandomValues(new Uint8Array(22)), (byte) => letters[byte % letters.length]).join("");
};

/** Reads an address such as `nats://user:password@host:4222`. A name without a password is a token. */
export function parseServer(url: string): Server {
	const rest = url.trim().replace(/^.*?:\/\//, "");
	const at = rest.lastIndexOf("@");
	const place = rest.slice(at + 1);
	const colon = place.lastIndexOf(":");
	const hasPort = colon > place.lastIndexOf("]");
	const port = hasPort ? place.slice(colon + 1).replace(/\/.*$/, "") : "";
	if (port !== "" && !/^\d+$/.test(port)) throw new NatsError("Error", `invalid port '${port}'`);
	const host = (hasPort ? place.slice(0, colon) : place).replace(/^\[|\]$/g, "") || "localhost";
	const login = at < 0 ? [] : rest.slice(0, at).split(/:(.*)/s, 2);
	const [user, password] = login.map((text) => (text === "" ? undefined : decodeURIComponent(text)));
	return { host, port: Number(port || 4222), user, password, failures: 0 };
}

/** Gets either a line, or a message and the number of its subscription. */
type Visit = (line: string, message: NatsMessage | undefined, id: number) => void;

/** Takes the messages out of the bytes that come. */
class Parser {
	#chunks: Uint8Array[] = [];
	#size = 0;
	/** So many bytes are needed at least to go on. */
	#needed = 1;
	readonly #visit: Visit;

	constructor(visit: Visit) {
		this.#visit = visit;
	}

	push(chunk: Uint8Array): void {
		this.#chunks.push(chunk);
		this.#size += chunk.length;
		if (this.#size < this.#needed) return;
		let bytes = chunk;
		if (this.#chunks.length > 1) {
			bytes = new Uint8Array(this.#size);
			let at = 0;
			for (const part of this.#chunks) {
				bytes.set(part, at);
				at += part.length;
			}
		}
		const rest = bytes.subarray(this.#parse(bytes));
		this.#chunks = rest.length > 0 ? [rest] : [];
		this.#size = rest.length;
	}

	/** Returns where the first message starts that is not complete. */
	#parse(bytes: Uint8Array): number {
		for (let at = 0; ; ) {
			const end = bytes.indexOf(LF, at);
			this.#needed = bytes.length - at + 1;
			if (end < 0) return at;
			const line = bytesToString(bytes, at, bytes[end - 1] === 13 ? end - 1 : end);
			const isWithHeaders = line.startsWith("HMSG ");
			if (!isWithHeaders && !line.startsWith("MSG ")) {
				this.#visit(line, undefined, 0);
				at = end + 1;
				continue;
			}
			const parts = line.split(/[ \t]+/);
			const size = Number(parts.pop());
			const headerSize = isWithHeaders ? Number(parts.pop()) : 0;
			const start = end + 1;
			if (bytes.length < start + size + 2) {
				this.#needed = start + size + 2 - at;
				return at;
			}
			const [, subject = "", id, reply = ""] = parts;
			const payload = bytes.subarray(start + headerSize, start + size);
			const headers = isWithHeaders ? bytes.subarray(start, start + headerSize) : undefined;
			at = start + size + 2;
			this.#visit("MSG", { subject, reply, headers, payload }, Number(id));
		}
	}
}

export class NatsConnection {
	readonly #options: NatsOptions;
	#servers: Server[];
	#connection: Connection | undefined;
	#info: ServerInfo = {};
	#isClosed = false;
	#lastError: string | undefined;
	/** Lines and messages that have not been sent yet. */
	#waiting: Uint8Array[] = [];
	#waitingSize = 0;
	#isSending = false;
	#nextId = 1;
	readonly #subscriptions = new Map<number, { readonly subject: string; readonly visit: (message: NatsMessage) => void }>();
	readonly #inbox = `_INBOX.${randomName()}.`;
	#hasInbox = false;
	#requests = new Map<string, { done(message: NatsMessage): void; failed(error: Error): void }>();
	#timer: ReturnType<typeof setInterval> | undefined;
	#unanswered = 0;
	readonly #watchers = new Set<() => void>();

	private constructor(options: NatsOptions) {
		this.#options = options;
		this.#servers = [parseServer(options.url)];
	}

	/** Tries until the server is there or was tried often enough. */
	static async open(options: NatsOptions): Promise<NatsConnection> {
		const connection = new NatsConnection(options);
		for (let tries = 0; ; tries++) {
			let last: NatsError | undefined;
			for (const server of [...connection.#servers]) {
				try {
					await connection.#connect(server);
					return connection;
				} catch (error) {
					last = error as NatsError;
				}
			}
			if (tries >= options.mostReconnects || options.isStopped?.()) {
				connection.close();
				throw last ?? new NatsError("No server available for connection");
			}
			await sleep(options.reconnectWait);
		}
	}

	get isClosed(): boolean {
		return this.#isClosed;
	}

	get isConnected(): boolean {
		return this.#connection !== undefined;
	}

	async #connect(server: Server): Promise<void> {
		const { host, tls: givenTls } = this.#options;
		let connection: Connection;
		try {
			connection = await host.connect(server, { timeout: connectTimeout });
		} catch (cause) {
			throw new NatsError("No server available for connection", (cause as Error).message, { cause });
		}
		const timer = setTimeout(() => connection.close(), connectTimeout);
		let isSecure = false;
		let isReady = false;
		try {
			let info: ServerInfo | undefined;
			const parser = new Parser((line, message, id) => {
				if (message) this.#subscriptions.get(id)?.visit(message);
				else if (line.startsWith("INFO ")) {
					info = JSON.parse(new TextDecoder().decode(stringToBytes(line.slice(5)))) as ServerInfo;
					this.#take(info, server);
				} else if (line === "PONG") {
					isReady = true;
					this.#unanswered = 0;
				} else if (line === "PING") this.#send(stringToBytes("PONG\r\n"));
				else if (line.startsWith("-ERR")) this.#hear(line.slice(4).trim().replace(/^'|'$/g, ""), isReady);
				else if (!line.startsWith("+OK")) throw new NatsError("Protocol Error", `Unexpected protocol: ${line.slice(0, 32)}`);
			});
			const pull = async (isDone: () => boolean): Promise<void> => {
				while (!isDone()) {
					const chunk = await connection.read();
					if (!chunk) throw new NatsError("Connection Closed");
					parser.push(chunk);
				}
			};
			await pull(() => info !== undefined);
			const known = info!;
			if (givenTls && !known.tls_required && !known.tls_available) throw new NatsError("Secure Connection not available");
			if (givenTls || known.tls_required) {
				connection = await connection.startTls({ serverName: server.host, ...(givenTls ?? { verifies: true }) }, connectTimeout);
				isSecure = true;
			}
			await connection.write(stringToBytes(`${await this.#greeting(server, known)}\r\nPING\r\n`));
			await pull(() => isReady);
			if (this.#isClosed) throw new NatsError("Connection Closed");
			this.#connection = connection;
			server.failures = 0;
			this.#unanswered = 0;
			this.#timer = setInterval(() => this.#ping(), pingInterval);
			const lines = [...this.#subscriptions].map(([id, { subject }]) => `SUB ${subject}  ${id}\r\n`);
			this.#waiting.unshift(stringToBytes(lines.join("")));
			this.#flush();
			this.#listen(connection, pull).catch(() => {});
		} catch (cause) {
			connection.close();
			// Only now a server says that it does not like the certificate, if it says anything.
			const isRefused = isSecure && !isReady;
			if (cause instanceof NatsError && !(isRefused && cause.problem === "Connection Closed")) throw cause;
			const isTls = isRefused || (cause instanceof ConnectionError && cause.reason === "tls");
			throw new NatsError(isTls ? "SSL Error" : "No server available for connection", (cause as Error).message, { cause });
		} finally {
			clearTimeout(timer);
		}
	}

	/** Servers tell of others that belong to them. */
	#take(info: ServerInfo, current: Server): void {
		this.#info = info;
		const { user, password } = current;
		for (const place of info.connect_urls ?? []) {
			const server = { ...parseServer(place), user, password };
			if (!this.#servers.some(({ host, port }) => host === server.host && port === server.port)) this.#servers.push(server);
		}
	}

	#hear(error: string, isReady: boolean): void {
		if (/^(authorization violation|user authentication|authentication (timeout|expired))/i.test(error)) {
			throw new NatsError("Authentication Violation", error);
		}
		if (!isReady) throw new NatsError("Error", error);
		this.#lastError = error;
		this.#options.log("warning", `NATS: ${error}`);
	}

	async #greeting(server: Server, { nonce = "", headers = false }: ServerInfo): Promise<string> {
		const { tls, jwt, seed } = this.#options;
		const login: Record<string, string | undefined> = {};
		if (server.user !== undefined && server.password === undefined) login.auth_token = server.user;
		else {
			login.user = server.user ?? this.#options.user;
			login.pass = server.user === undefined ? this.#options.password : server.password;
			login.auth_token = server.user === undefined ? this.#options.token : undefined;
		}
		if (seed !== undefined) {
			const key = await NatsKey.from(seed);
			if (jwt === undefined) login.nkey = key.publicKey;
			else login.jwt = jwt;
			login.sig = await key.sign(nonce);
		}
		const about = { verbose: false, pedantic: false, tls_required: tls !== undefined, name: "", lang: "typescript", version: "1" };
		const text = JSON.stringify({ ...login, ...about, protocol: 1, echo: true, headers, no_responders: headers });
		return `CONNECT ${bytesToString(new TextEncoder().encode(text))}`;
	}

	async #listen(connection: Connection, pull: (isDone: () => boolean) => Promise<void>): Promise<void> {
		let error: unknown;
		try {
			await pull(() => this.#connection !== connection);
		} catch (cause) {
			error = cause;
		}
		if (this.#connection !== connection) return;
		this.#connection = undefined;
		clearInterval(this.#timer);
		connection.close();
		if (this.#isClosed) return;
		this.#options.log("warning", `NATS: the connection is lost: ${this.#lastError ?? (error as Error)?.message}`);
		await this.#reconnect();
	}

	async #reconnect(): Promise<void> {
		const { mostReconnects, reconnectWait, log } = this.#options;
		// The server that was connected last is the last one to be tried.
		for (let i = 0; !this.#isClosed && this.#servers.length > 0; i++) {
			const [server] = this.#servers.splice(0, 1) as [Server];
			if (server.failures >= mostReconnects) continue;
			this.#servers.push(server);
			if (i % this.#servers.length === 0) await sleep(reconnectWait + Math.random() * 100);
			if (this.#isClosed) return;
			server.failures++;
			try {
				await this.#connect(server);
			} catch {
				continue;
			}
			log("information", `NATS: connected again to ${server.host}:${server.port}`);
			for (const watcher of this.#watchers) watcher();
			return;
		}
		this.close();
	}

	/** Calls something each time the connection is there again, and when it is given up. Returns what ends that. */
	watch(visit: () => void): () => void {
		this.#watchers.add(visit);
		return () => this.#watchers.delete(visit);
	}

	#ping(): void {
		if (++this.#unanswered > 2) this.#connection?.close();
		else this.#send(stringToBytes("PING\r\n"));
	}

	#send(bytes: Uint8Array): void {
		if (this.#isClosed) throw new NatsError("Connection Closed");
		if (!this.#connection && this.#waitingSize + bytes.length > mostPending) throw new NatsError("Insufficient Buffer");
		this.#waiting.push(bytes);
		this.#waitingSize += bytes.length;
		if (!this.#isSending) queueMicrotask(() => this.#flush());
	}

	/** Sends all that waits in one piece. */
	async #flush(): Promise<void> {
		if (this.#isSending) return;
		this.#isSending = true;
		try {
			while (this.#connection && this.#waiting.length > 0) {
				const all = new Uint8Array(this.#waiting.reduce((sum, { length }) => sum + length, 0));
				let at = 0;
				for (const part of this.#waiting) {
					all.set(part, at);
					at += part.length;
				}
				this.#waiting = [];
				this.#waitingSize = 0;
				await this.#connection.write(all);
			}
		} catch {
			// The side that reads finds out that the connection is broken.
		} finally {
			this.#isSending = false;
		}
	}

	/** `payload` must stay as it is. */
	publish(subject: string, payload: Uint8Array = noBytes, { reply = "", headers }: PublishOptions = {}): void {
		if (subject === "" || /\s/.test(subject)) throw new NatsError("Invalid Subject");
		const size = payload.length + (headers?.length ?? 0);
		if (size > (this.#info.max_payload ?? Number.POSITIVE_INFINITY)) throw new NatsError("Maximum Payload Exceeded");
		const start = headers ? `HPUB ${subject} ${reply} ${headers.length} ${size}\r\n` : `PUB ${subject} ${reply} ${size}\r\n`;
		const bytes = new Uint8Array(start.length + size + 2);
		bytes.set(stringToBytes(start));
		if (headers) bytes.set(headers, start.length);
		bytes.set(payload, start.length + size - payload.length);
		bytes.set([13, LF], bytes.length - 2);
		this.#send(bytes);
	}

	/** Calls `visit` with each message for a subject. Returns what ends that. */
	subscribe(subject: string, visit: (message: NatsMessage) => void): () => void {
		const id = this.#nextId++;
		this.#subscriptions.set(id, { subject, visit });
		if (this.#connection) this.#send(stringToBytes(`SUB ${subject}  ${id}\r\n`));
		return () => {
			this.#subscriptions.delete(id);
			if (this.#connection && !this.#isClosed) this.#send(stringToBytes(`UNSUB ${id}\r\n`));
		};
	}

	/** A subject that nobody else knows. */
	newInbox(): string {
		return `_INBOX.${randomName()}`;
	}

	/** Sends a message and waits for the answer. */
	request(subject: string, payload: Uint8Array, timeout: number, headers?: Uint8Array): Promise<NatsMessage> {
		if (!this.#hasInbox) {
			this.#hasInbox = true;
			this.subscribe(`${this.#inbox}*`, (message) => this.#requests.get(message.subject)?.done(message));
		}
		const reply = `${this.#inbox}${this.#nextId++}`;
		return new Promise((done, failed) => {
			const end = (): void => {
				clearTimeout(timer);
				this.#requests.delete(reply);
			};
			const fail = (error: Error): void => {
				end();
				failed(error);
			};
			const timer = setTimeout(() => fail(new NatsError("Timeout")), timeout);
			this.#requests.set(reply, {
				done(message) {
					end();
					const isUnheard = message.headers && message.payload.length === 0 && statusOf(message.headers)?.code === 503;
					if (isUnheard) failed(new NatsError("No responders available for request"));
					else done(message);
				},
				failed: fail,
			});
			try {
				this.publish(subject, payload, { reply, headers });
			} catch (error) {
				fail(error as Error);
			}
		});
	}

	/** Sends what waits, and ends the connection. */
	async drain(): Promise<void> {
		const end = Date.now() + connectTimeout;
		while (this.#connection && (this.#isSending || this.#waiting.length > 0) && Date.now() < end) {
			await this.#flush();
			await sleep(1);
		}
		this.close();
	}

	close(): void {
		if (this.#isClosed) return;
		this.#isClosed = true;
		clearInterval(this.#timer);
		this.#connection?.close();
		this.#connection = undefined;
		const error = new NatsError("Connection Closed");
		for (const { failed } of this.#requests.values()) failed(error);
		for (const watcher of this.#watchers) watcher();
	}
}
