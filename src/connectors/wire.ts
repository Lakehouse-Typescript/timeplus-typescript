import { type Connection, ConnectionError } from "./host.ts";

/** Reads whole pieces from a connection, whichever way the bytes come. */
export class Wire {
	#connection: Connection;
	#chunk: Uint8Array = new Uint8Array();
	#at = 0;

	constructor(connection: Connection) {
		this.#connection = connection;
	}

	/** True if there is something that has come but was not taken. */
	get hasBytes(): boolean {
		return this.#at < this.#chunk.length;
	}

	write(bytes: Uint8Array): Promise<void> {
		return this.#connection.write(bytes);
	}

	close(): void {
		this.#connection.close();
	}

	async startTls(...args: Parameters<Connection["startTls"]>): Promise<void> {
		this.#connection = await this.#connection.startTls(...args);
	}

	/** Returns false at the end. */
	async #more(): Promise<boolean> {
		const chunk = await this.#connection.read();
		if (!chunk) return false;
		if (!this.hasBytes) this.#chunk = chunk;
		else {
			const rest = this.#chunk.subarray(this.#at);
			const joined = new Uint8Array(rest.length + chunk.length);
			joined.set(rest);
			joined.set(chunk, rest.length);
			this.#chunk = joined;
		}
		this.#at = 0;
		return true;
	}

	/** The next bytes without taking them, if all of them have come already. */
	peek(length: number): Uint8Array | undefined {
		return this.#chunk.length - this.#at < length ? undefined : this.#chunk.subarray(this.#at, this.#at + length);
	}

	/** The next bytes, if all of them have come already. */
	takeNow(length: number): Uint8Array | undefined {
		if (this.#chunk.length - this.#at < length) return undefined;
		this.#at += length;
		return this.#chunk.subarray(this.#at - length, this.#at);
	}

	/** The next bytes. They stay as they are. */
	async take(length: number): Promise<Uint8Array> {
		const { length: size } = this.#chunk;
		if (size - this.#at < length) {
			// Large pieces are put together at once.
			const piece = new Uint8Array(length);
			let filled = size - this.#at;
			piece.set(this.#chunk.subarray(this.#at));
			this.#chunk = new Uint8Array();
			this.#at = 0;
			while (filled < length) {
				if (!(await this.#more())) throw new ConnectionError("closed", "The other side has closed the connection");
				const part = this.#chunk.subarray(0, length - filled);
				piece.set(part, filled);
				filled += part.length;
				this.#at = part.length;
			}
			return piece;
		}
		this.#at += length;
		return this.#chunk.subarray(this.#at - length, this.#at);
	}

	/** The next bytes up to a byte that ends them, without it. */
	async takeUntil(end: number): Promise<Uint8Array> {
		for (let from = 0; ; ) {
			const place = this.#chunk.indexOf(end, this.#at + from);
			if (place >= 0) {
				const piece = this.#chunk.subarray(this.#at, place);
				this.#at = place + 1;
				return piece;
			}
			from = this.#chunk.length - this.#at;
			if (!(await this.#more())) throw new ConnectionError("closed", "The other side has closed the connection");
		}
	}

	/** Whatever comes next, or nothing at the end. */
	async next(): Promise<Uint8Array | undefined> {
		if (!this.hasBytes && !(await this.#more())) return undefined;
		const rest = this.#chunk.subarray(this.#at);
		this.#at = this.#chunk.length;
		return rest;
	}
}
