import { bytesToString } from "../../common/bstr.ts";
import { ByteReader } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { NetError } from "../../common/remote-errors.ts";

/** The socket is told to wait when this many bytes are here that nobody has read. */
const HIGH_WATER = 4 << 20;
const INITIAL_SIZE = 1 << 16;

export const endOfInput = (): DbError => new DbError("ATTEMPT_TO_READ_AFTER_EOF", "Attempt to read after eof");

/** True for errors that say that bytes are missing. */
export const isShortInput = (error: unknown): boolean =>
	error instanceof DbError && (error.codeName === "ATTEMPT_TO_READ_AFTER_EOF" || error.codeName === "CANNOT_READ_ALL_DATA");

/** Where bytes come from, such as a socket. */
export interface ByteFlow {
	on(event: "data", listener: (chunk: Uint8Array) => void): unknown;
	on(event: "end" | "close" | "error", listener: () => void): unknown;
	pause(): unknown;
	resume(): unknown;
}

/** Bytes that come from a socket, for whoever reads them one value after the other. Holds the other side back if nobody reads. */
export class ByteInput {
	readonly #flow: ByteFlow;
	/** Bytes that were given out may still be in use, so they are never written again. */
	#bytes: Uint8Array = new Uint8Array(0);
	#start = 0;
	#end = 0;
	#hasEnded = false;
	#isPaused = false;
	#wanted = 0;
	#received = 0;
	#wake: (() => void) | undefined;
	/** Called when bytes come or the input ends, while nobody waits for bytes. */
	onChange: (() => void) | undefined;
	/** After so many milliseconds without a byte, {@link wait} throws if it was given no time of its own. */
	patience: { readonly milliseconds: number; readonly address: string } | undefined;

	constructor(flow: ByteFlow) {
		this.#flow = flow;
		flow.on("data", (chunk) => this.#add(chunk));
		const end = () => {
			this.#hasEnded = true;
			this.#notify();
		};
		flow.on("end", end);
		flow.on("close", end);
		flow.on("error", end);
	}

	/** Number of bytes that are here. */
	get available(): number {
		return this.#end - this.#start;
	}

	/** Number of bytes that were read so far. */
	get position(): number {
		return this.#received - this.available;
	}

	/** True if there is nothing left and nothing more will come. */
	get isAtEnd(): boolean {
		return this.#hasEnded && this.available === 0;
	}

	#add(chunk: Uint8Array): void {
		this.#received += chunk.length;
		if (this.available === 0 && this.#wanted <= chunk.length) {
			this.#bytes = chunk;
			this.#start = 0;
			this.#end = chunk.length;
		} else {
			if (this.#end + chunk.length > this.#bytes.length) this.#grow(chunk.length);
			this.#bytes.set(chunk, this.#end);
			this.#end += chunk.length;
		}
		if (!this.#isPaused && this.available >= Math.max(HIGH_WATER, this.#wanted)) {
			this.#isPaused = true;
			this.#flow.pause();
		}
		this.#notify();
	}

	#grow(extra: number): void {
		const grown = new Uint8Array(Math.max(INITIAL_SIZE, this.#wanted, 2 * (this.available + extra)));
		grown.set(this.#bytes.subarray(this.#start, this.#end));
		this.#bytes = grown;
		this.#end -= this.#start;
		this.#start = 0;
	}

	#notify(): void {
		if (this.#wake) {
			if (this.available >= this.#wanted || this.#hasEnded) this.#wake();
		} else this.onChange?.();
	}

	/**
	 * Waits until `count` bytes are here, or the input ends, or no byte has come for `idle` milliseconds. Returns false if there are
	 * fewer bytes.
	 */
	async wait(count: number, idle?: number): Promise<boolean> {
		if (this.available >= count) return true;
		if (this.#hasEnded) return false;
		const pause = idle ?? (this.patience?.milliseconds || undefined);
		this.#wanted = count;
		if (this.#isPaused) {
			this.#isPaused = false;
			this.#flow.resume();
		}
		for (;;) {
			const before = this.available;
			let isIdle = false;
			await new Promise<void>((resolve) => {
				const timer =
					pause === undefined
						? undefined
						: setTimeout(() => {
								isIdle = this.available === before;
								resolve();
							}, pause);
				this.#wake = () => {
					clearTimeout(timer);
					resolve();
				};
			});
			this.#wake = undefined;
			if (this.available >= count || this.#hasEnded) break;
			if (!isIdle) continue;
			if (idle !== undefined) break;
			this.#wanted = 0;
			const { address, milliseconds } = this.patience!;
			throw new NetError("SOCKET_TIMEOUT", `Timeout exceeded while reading from socket (${address}, ${milliseconds} ms)`);
		}
		this.#wanted = 0;
		return this.available >= count;
	}

	/** Waits until `count` bytes are here; it is an error if they do not come. */
	async need(count: number): Promise<void> {
		if (this.available < count && !(await this.wait(count))) throw endOfInput();
	}

	/** The next byte, which must be here, without taking it. */
	peek(): number {
		return this.#bytes[this.#start]!;
	}

	/** Passes over bytes that are here. */
	skip(count: number): void {
		this.#start += count;
	}

	/** What is here. Whoever reads it says with {@link skip} how much was taken. */
	reader(): ByteReader {
		return new ByteReader(this.#bytes, this.#start, this.#end);
	}

	/** The next bytes, sharing memory. */
	async take(count: number): Promise<Uint8Array> {
		await this.need(count);
		const taken = this.#bytes.subarray(this.#start, this.#start + count);
		this.#start += count;
		return taken;
	}

	/** All bytes that are here, at least one; nothing at the end of the input. */
	async takeSome(): Promise<Uint8Array | undefined> {
		return (await this.wait(1)) ? this.take(this.available) : undefined;
	}

	async u8(): Promise<number> {
		await this.need(1);
		return this.#bytes[this.#start++]!;
	}

	async u64(): Promise<bigint> {
		const reader = new ByteReader(await this.take(8));
		return reader.u64();
	}

	async varUInt(): Promise<number> {
		let value = 0;
		let factor = 1;
		for (let i = 0; i < 10; i++) {
			const byte = this.available > 0 ? this.#bytes[this.#start++]! : await this.u8();
			value += (byte & 127) * factor;
			if (byte < 128) break;
			factor *= 128;
		}
		return value;
	}

	/** A byte string after its length. */
	async string(limit = 1 << 30): Promise<string> {
		const length = await this.varUInt();
		if (length > limit) throw new DbError("TOO_LARGE_STRING_SIZE", "Too large string size.");
		return length === 0 ? "" : bytesToString(await this.take(length));
	}
}
