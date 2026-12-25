import type { Files } from "../storage/files.ts";

/** What connectors need from the place where the engine runs. Browsers have none of it. */

export interface Address {
	readonly host: string;
	readonly port: number;
}

/** How a connection is encrypted. Certificates and keys are text in PEM format. */
export interface TlsOptions {
	/** Certificates to trust instead of the well-known ones. */
	readonly ca?: string | undefined;
	readonly certificate?: string | undefined;
	readonly key?: string | undefined;
	readonly keyPassword?: string | undefined;
	/** Without it, any certificate will do. */
	readonly verifies: boolean;
	/** Whether the certificate must be for the name of the host; that is so if it is left out. */
	readonly checksName?: boolean;
	/** The name that the other side is asked for, if it is not the one of the address. */
	readonly serverName?: string | undefined;
}

export interface ConnectOptions {
	readonly tls?: TlsOptions | undefined;
	/** Milliseconds until it counts as failed. */
	readonly timeout: number;
}

/** Bytes that go both ways. */
export interface Connection {
	/** Done when more can be written. */
	write(bytes: Uint8Array): Promise<void>;
	/** The next bytes, or nothing if the other side has closed the connection. */
	read(): Promise<Uint8Array | undefined>;
	close(): void;
	/** Goes on encrypted. Nothing may be underway. */
	startTls(options: TlsOptions, timeout: number): Promise<Connection>;
}

/** Why there is no connection. */
export type ConnectionFailure = "refused" | "reset" | "closed" | "timeout" | "unknown host" | "unreachable" | "tls" | "other";

export class ConnectionError extends Error {
	readonly reason: ConnectionFailure;

	constructor(reason: ConnectionFailure, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "ConnectionError";
		this.reason = reason;
	}
}

export interface Host {
	connect(address: Address, options: ConnectOptions): Promise<Connection>;
	/** `fetch` for servers whose certificates are not the usual ones. */
	fetchWith(tls: TlsOptions): typeof fetch;
	/** All files of the machine. Paths begin at the root. */
	readonly files: Files;
	/** The path from the root for one that may begin somewhere else. */
	fullPath(path: string): string;
	readonly environment: Readonly<Record<string, string | undefined>>;
	/** Name of the machine. */
	readonly name: string;
}

/** `host:port`, `[::1]:port` or `host`, in a list with commas. */
export function parseAddresses(list: string, defaultPort: number): Address[] {
	return list
		.split(",")
		.map((one) => one.trim())
		.filter((one) => one !== "")
		.map((one) => parseAddress(one, defaultPort));
}

export function parseAddress(text: string, defaultPort: number): Address {
	const [, v6, plain, port] = /^(?:\[([^\]]*)\]|([^:]*))(?::(\d+))?$/.exec(text) ?? [];
	const host = v6 ?? plain;
	return host === undefined ? { host: text, port: defaultPort } : { host, port: port === undefined ? defaultPort : Number(port) };
}
