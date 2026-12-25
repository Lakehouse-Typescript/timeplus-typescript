import { type ClientRequest, request as requestPlain } from "node:http";
import { request as requestSecure } from "node:https";
import { connect as connectPlain, isIP, type Socket } from "node:net";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { type ConnectionOptions, connect as connectSecure, type PeerCertificate } from "node:tls";
import { DiskFiles } from "../storage/disk-files.ts";
import {
	type Address,
	type Connection,
	ConnectionError,
	type ConnectionFailure,
	type ConnectOptions,
	type Host,
	type TlsOptions,
} from "./host.ts";
import { type PatientFetch, patientFetch } from "./patient-fetch.ts";

/** Connections, files and variables of the machine that Node.js runs on. */

const reasons: Readonly<Record<string, ConnectionFailure>> = {
	ECONNREFUSED: "refused",
	ECONNRESET: "reset",
	EPIPE: "reset",
	ENOTFOUND: "unknown host",
	EAI_AGAIN: "unknown host",
	EHOSTUNREACH: "unreachable",
	ENETUNREACH: "unreachable",
	ETIMEDOUT: "timeout",
};

/** Bytes that may wait to be read before the other side has to stop. */
const mostWaiting = 1 << 22;

function failureOf(error: unknown, isSecure = false): ConnectionError {
	if (error instanceof ConnectionError) return error;
	const { code = "", message, errors } = error as { code?: string; message: string; errors?: { code?: string; message: string }[] };
	const first = errors?.[0];
	const reason = reasons[code] ?? reasons[first?.code ?? ""] ?? (isSecure ? "tls" : "other");
	return new ConnectionError(reason, message || first?.message || code, { cause: error });
}

function tlsOptionsOf(
	{ ca, certificate, key, keyPassword, verifies, checksName = true, serverName }: TlsOptions,
	host: string,
): ConnectionOptions {
	const name = serverName ?? host;
	return {
		rejectUnauthorized: verifies,
		...(isIP(name) === 0 && { servername: name }),
		...(ca && { ca }),
		...(certificate && { cert: certificate }),
		...(key && { key }),
		...(keyPassword && { passphrase: keyPassword }),
		...(!checksName && { checkServerIdentity: (_name: string, _certificate: PeerCertificate) => undefined }),
	};
}

class SocketConnection implements Connection {
	readonly #socket: Socket;
	readonly #host: string;
	readonly #chunks: Uint8Array[] = [];
	#waiting = 0;
	#isEnded = false;
	#error: ConnectionError | undefined;
	#wake: (() => void) | undefined;
	readonly #listeners: readonly (readonly [string, (...args: never[]) => void])[];

	constructor(socket: Socket, host: string) {
		this.#socket = socket;
		this.#host = host;
		const end = (): void => {
			this.#isEnded = true;
			this.#wake?.();
		};
		this.#listeners = [
			[
				"data",
				(chunk: Buffer) => {
					this.#chunks.push(chunk);
					this.#waiting += chunk.length;
					if (this.#waiting > mostWaiting) socket.pause();
					this.#wake?.();
				},
			],
			["end", end],
			["close", end],
			[
				"error",
				(error: Error) => {
					this.#error = failureOf(error);
					end();
				},
			],
		];
		for (const [event, listener] of this.#listeners) socket.on(event, listener as () => void);
	}

	write(bytes: Uint8Array): Promise<void> {
		return new Promise((done, failed) => {
			if (this.#isEnded) failed(this.#error ?? new ConnectionError("closed", "The connection is closed"));
			else this.#socket.write(bytes, (error) => (error ? failed(failureOf(error)) : done()));
		});
	}

	async read(): Promise<Uint8Array | undefined> {
		for (;;) {
			const chunk = this.#chunks.shift();
			if (chunk) {
				this.#waiting -= chunk.length;
				if (this.#waiting === 0) this.#socket.resume();
				return chunk;
			}
			if (this.#error) throw this.#error;
			if (this.#isEnded) return undefined;
			await new Promise<void>((resolve) => {
				this.#wake = resolve;
			});
			this.#wake = undefined;
		}
	}

	close(): void {
		this.#socket.destroy();
		this.#isEnded = true;
		this.#wake?.();
	}

	startTls(options: TlsOptions, timeout: number): Promise<Connection> {
		for (const [event, listener] of this.#listeners) this.#socket.off(event, listener as () => void);
		return opened(connectSecure({ socket: this.#socket, ...tlsOptionsOf(options, this.#host) }), this.#host, timeout, true);
	}
}

/** Waits until the other side has answered. */
function opened(socket: Socket, host: string, timeout: number, isSecure: boolean): Promise<Connection> {
	return new Promise((done, failed) => {
		const fail = (error: unknown): void => {
			clearTimeout(timer);
			socket.destroy();
			failed(failureOf(error, isSecure));
		};
		const timer = setTimeout(() => fail(new ConnectionError("timeout", "connect timed out")), timeout);
		const closed = (): void => fail(new ConnectionError("closed", "Disconnected while connecting"));
		socket.once("error", fail);
		socket.once("close", closed);
		socket.once(isSecure ? "secureConnect" : "connect", () => {
			clearTimeout(timer);
			socket.off("error", fail);
			socket.off("close", closed);
			done(new SocketConnection(socket, host));
		});
	});
}

/** Fails with the same error as `fetch` of Node.js if there is no connection in time. */
function limitConnecting(request: ClientRequest, timeout: number): void {
	request.once("socket", (socket) => {
		if (!socket.connecting) return;
		let address = "";
		socket.once("connectionAttempt", (ip, port) => {
			address = `${ip}:${port}`;
		});
		const late = (): void => {
			const error = new Error(`Connect Timeout Error (attempted address: ${address}, timeout: ${timeout}ms)`);
			request.destroy(Object.assign(error, { code: "UND_ERR_CONNECT_TIMEOUT" }));
		};
		const timer = setTimeout(late, timeout);
		for (const event of ["connect", "close"]) socket.once(event, () => clearTimeout(timer));
	});
}

/** Sends a request and gives the answer in the form that `fetch` has. */
function requestWith(tls: TlsOptions): PatientFetch {
	return async (input, init) => {
		const given = new Request(input as string | URL | Request, { ...init, duplex: "half" } as RequestInit);
		const url = new URL(given.url);
		const isSecure = url.protocol === "https:";
		return new Promise<Response>((done, failed) => {
			const outgoing = (isSecure ? requestSecure : requestPlain)(
				url,
				{
					method: given.method,
					headers: Object.fromEntries(given.headers),
					signal: given.signal,
					...(isSecure && tlsOptionsOf(tls, url.hostname)),
				},
				(incoming) => {
					const headers = new Headers();
					for (const [name, value] of Object.entries(incoming.headers)) for (const one of [value ?? []].flat()) headers.append(name, one);
					const status = incoming.statusCode ?? 0;
					const isEmpty = status === 204 || status === 304 || given.method === "HEAD";
					if (isEmpty) incoming.resume();
					const body = isEmpty ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array<ArrayBuffer>>);
					done(new Response(body, { status, statusText: incoming.statusMessage ?? "", headers }));
				},
			);
			const { connectTimeout = 0 } = init ?? {};
			if (connectTimeout > 0) limitConnecting(outgoing, connectTimeout);
			// A request that was stopped can fail more than once.
			outgoing.on("error", (cause) => failed(new TypeError("fetch failed", { cause })));
			const body = init?.body;
			if (!given.body) outgoing.end();
			else if (typeof body === "string" || body instanceof Uint8Array) {
				const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
				outgoing.setHeader("content-length", bytes.length);
				outgoing.end(bytes);
			} else Readable.fromWeb(given.body as Parameters<typeof Readable.fromWeb>[0]).pipe(outgoing);
		});
	};
}

/** Ports of other services, which `fetch` refuses for the sake of web pages. */
const refusedPorts = new Set(
	(
		"1 7 9 11 13 15 17 19 20 21 22 23 25 37 42 43 53 69 77 79 87 95 101 102 103 104 109 110 111 113 115 117 119 123 135 137 139 143 161 179 " +
		"389 427 465 512 513 514 515 526 530 531 532 540 548 554 556 563 587 601 636 989 990 993 995 1719 1720 1723 2049 3659 4045 4190 " +
		"5060 5061 6000 6566 6665 6666 6667 6668 6669 6679 6697 10080"
	).split(" "),
);

const requestAnywhere = requestWith({ verifies: true });

/** `fetch` for servers on any port. */
export const nodeFetch: PatientFetch = (input, init) => {
	const { port } = new URL(input instanceof Request ? input.url : input);
	return refusedPorts.has(port) ? requestAnywhere(input, init) : patientFetch(input, init);
};

/** The machine as a {@link Host}. */
export class NodeHost implements Host {
	readonly usualTls: Host["usualTls"];
	readonly files = new DiskFiles("/");
	readonly environment = process.env;
	readonly name = hostname();
	readonly fullPath = (path: string): string => resolve(path);

	constructor({ usualTls }: Pick<Host, "usualTls"> = {}) {
		this.usualTls = usualTls;
	}

	connect({ host, port }: Address, { tls, timeout }: ConnectOptions): Promise<Connection> {
		// A path names a socket of the machine itself.
		const options = host.startsWith("/") ? { path: host } : { host, port, noDelay: true, keepAlive: true };
		return opened(
			tls ? connectSecure({ ...options, ...tlsOptionsOf(tls, host) }) : connectPlain(options),
			host,
			timeout,
			tls !== undefined,
		);
	}

	fetchWith(tls: TlsOptions): PatientFetch {
		return requestWith(tls);
	}
}
