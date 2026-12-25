import type { ByteOutput } from "../wire/byte-output.ts";
import { reasonOf } from "./status.ts";

export interface ResponseOptions {
	readonly version: "HTTP/1.0" | "HTTP/1.1";
	/** The client wants the header only. */
	readonly isHead: boolean;
	readonly keepAlive: boolean;
	/** Seconds, and how many more requests may come on this connection. */
	readonly keepAliveTimeout: number;
	readonly requestsLeft: number;
}

const crlf = Buffer.from("\r\n");
const lastChunk = Buffer.from("0\r\n\r\n");

/** The answer to a request. The header leaves with the first bytes of the body, or before it while a query tells how far it is. */
export class HttpResponse {
	status = 200;
	keepAlive: boolean;
	/** Without it, the end of the body is the end of the connection. */
	isChunked = false;
	/** Called when the header is about to leave, to set the fields that stand last. */
	beforeHeader: (() => void) | undefined;
	/** Written behind all other fields, once the body begins. */
	summary: (() => string) | undefined;
	readonly isHead: boolean;
	readonly #options: ResponseOptions;
	readonly #output: ByteOutput;
	readonly #fields: [name: string, value: string][];
	#state: "new" | "header" | "body" | "ended" = "new";

	constructor(output: ByteOutput, options: ResponseOptions) {
		this.#output = output;
		this.#options = options;
		this.isHead = options.isHead;
		this.keepAlive = options.keepAlive;
		this.#fields = [
			["Date", new Date().toUTCString()],
			["Connection", options.keepAlive ? "Keep-Alive" : "Close"],
		];
	}

	/** True once something was sent. */
	get hasStarted(): boolean {
		return this.#state !== "new";
	}

	get hasEnded(): boolean {
		return this.#state === "ended";
	}

	/** Sets a field, in its place if it is there. */
	set(name: string, value: string): this {
		const known = this.#fields.find(([own]) => own.toLowerCase() === name.toLowerCase());
		if (known) known[1] = value;
		else this.#fields.push([name, value]);
		return this;
	}

	/** Answers with chunks, if the client knows them. */
	useChunks(): this {
		if (this.#options.version === "HTTP/1.1") {
			this.isChunked = true;
			this.set("Transfer-Encoding", "chunked");
		}
		return this;
	}

	/** Tells the client how long the connection stays open for more requests. */
	announceKeepAlive(): void {
		const { keepAliveTimeout, requestsLeft } = this.#options;
		if (this.keepAlive && keepAliveTimeout > 0) this.set("Keep-Alive", `timeout=${keepAliveTimeout}, max=${requestsLeft}`);
	}

	#send(...parts: readonly Uint8Array[]): Promise<void> | undefined {
		return this.#output.sendAll(parts);
	}

	#headerText(): string {
		this.beforeHeader?.();
		const { version } = this.#options;
		if (!this.isChunked && !this.#fields.some(([name]) => name === "Content-Length")) this.keepAlive = false;
		if (!this.keepAlive) this.set("Connection", "Close");
		const lines = this.#fields.map(([name, value]) => `${name}: ${value.replace(/[\r\n]+/g, " ")}`);
		return `${[`${version} ${this.status} ${reasonOf(this.status)}`, ...lines].join("\r\n")}\r\n`;
	}

	/** Sends one more field while the header is still open, which it is as long as there is no body. */
	addProgress(name: string, value: string): void {
		if (this.#state === "body" || this.#state === "ended" || this.isHead) return;
		const start = this.#state === "new" ? this.#headerText() : "";
		this.#state = "header";
		this.#send(Buffer.from(`${start}${name}: ${value}\r\n`, "latin1"));
	}

	/** What is left of the header. */
	#restOfHeader(): Uint8Array[] {
		if (this.#state === "body") return [];
		const start = this.#state === "new" ? this.#headerText() : "";
		const summary = this.summary && !this.isHead ? `x-timeplus-summary: ${this.summary()}\r\n` : "";
		this.#state = "body";
		return [Buffer.from(`${start}${summary}\r\n`, "latin1")];
	}

	/** Sends a part of the body. The bytes must not be changed any more. The promise is kept when there is room for more. */
	write(bytes: Uint8Array): Promise<void> | undefined {
		if (bytes.length === 0 || this.#state === "ended") return undefined;
		const header = this.#restOfHeader();
		if (this.isHead) return header.length > 0 ? this.#send(...header) : undefined;
		if (!this.isChunked) return this.#send(...header, bytes);
		return this.#send(...header, Buffer.from(`${bytes.length.toString(16).toUpperCase()}\r\n`), bytes, crlf);
	}

	/** Sends the last part of the body and says that it is over. */
	end(bytes?: Uint8Array): void {
		if (this.#state === "ended") return;
		if (bytes) void this.write(bytes);
		const parts = this.#restOfHeader();
		if (this.isChunked && !this.isHead) parts.push(lastChunk);
		if (parts.length > 0) this.#send(...parts);
		this.#state = "ended";
	}

	/** Sends a whole body with its size. */
	endWithSize(bytes: Uint8Array): void {
		this.isChunked = false;
		this.set("Content-Length", String(bytes.length));
		this.end(bytes);
	}

	/** Answers with nothing but a status, and ends the connection. */
	refuse(status: number): void {
		if (this.hasStarted) return;
		this.#state = "ended";
		this.keepAlive = false;
		this.#send(Buffer.from(`HTTP/1.1 ${status} ${reasonOf(status)}\r\nConnection: Close\r\n\r\n`));
	}
}
