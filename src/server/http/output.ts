import { constants } from "node:zlib";
import type { ByteTransform } from "../../common/compression/index.ts";
import {
	type CompressionMethod,
	contentEncodingOf,
	joinBytes,
	Lz4FrameCompressor,
	type NodeStream,
	newCompressor,
	nodeCompressor,
} from "../../common/compression/index.ts";
import type { TemporaryStorage, UnnamedFile } from "../../storage/temporary-data.ts";
import type { HttpResponse } from "./response.ts";

/** What the bytes of a result go through on their way to the client. */

/** Compresses the body as HTTP knows it. */
interface BodyEncoder {
	/** What was put in can be read at once by the client, so rows of a live query do not wait. */
	push(bytes: Uint8Array): Promise<Uint8Array> | Uint8Array;
	finish(): Promise<Uint8Array> | Uint8Array;
}

const flushKinds: Partial<Record<CompressionMethod, number>> = {
	gzip: constants.Z_SYNC_FLUSH,
	deflate: constants.Z_SYNC_FLUSH,
	br: constants.BROTLI_OPERATION_FLUSH,
	zstd: constants.ZSTD_e_flush,
};

/** Compression by Node.js in another thread. */
class NodeEncoder implements BodyEncoder {
	readonly #stream: NodeStream;
	readonly #flushKind: number | undefined;
	readonly #ready: Uint8Array[] = [];

	constructor(stream: NodeStream, method: CompressionMethod) {
		this.#stream = stream;
		this.#flushKind = flushKinds[method];
		stream.on("data", (bytes: Uint8Array) => this.#ready.push(bytes));
	}

	async push(bytes: Uint8Array): Promise<Uint8Array> {
		this.#stream.write(bytes);
		await new Promise<void>((resolve) => this.#stream.flush(this.#flushKind, () => resolve()));
		return joinBytes(this.#ready.splice(0));
	}

	async finish(): Promise<Uint8Array> {
		await new Promise<void>((resolve) => this.#stream.once("end", resolve).end());
		return joinBytes(this.#ready.splice(0));
	}
}

function newEncoder(method: CompressionMethod, level: number): BodyEncoder {
	const stream = nodeCompressor(method, { level });
	if (stream) return new NodeEncoder(stream, method);
	if (method !== "lz4") return newCompressor(method, { level });
	const frame = new Lz4FrameCompressor(level);
	return { push: (bytes) => joinBytes([frame.push(bytes), frame.flush()]), finish: () => frame.finish() };
}

/** So much is compressed at once. As much may wait meanwhile, then the query has to wait too. */
const BATCH = 1 << 20;

export interface ResultOutputOptions {
	/** Compression in the way of HTTP. */
	readonly method: CompressionMethod;
	readonly level: number;
	/** Compression in our own blocks, `compress=1`. */
	readonly blocks: ByteTransform | undefined;
	readonly hold: HoldOptions | undefined;
}

/** How much of a result waits before the answer begins. */
export interface HoldOptions {
	/** So many bytes wait in memory. */
	readonly size: number;
	/** What happens when there are more: the answer begins, or bytes are kept, in a file if there is a place for it, until the query ends. */
	readonly rest: "send" | "keep";
	readonly storage?: TemporaryStorage | undefined;
}

/** Sends a result. Until the first byte has left, an error can still change the status of the answer. */
export class ResultOutput {
	readonly #response: HttpResponse;
	readonly #options: ResultOutputOptions;
	readonly #encoder: BodyEncoder | undefined;
	#hold: HoldOptions | undefined;
	#held: Uint8Array[] = [];
	#heldSize = 0;
	/** Has the bytes that stand before those in memory. */
	#heldFile: UnnamedFile | undefined;
	#heldFileSize = 0;
	#waiting: Uint8Array[] = [];
	#waitingSize = 0;
	/** Set as long as something waits or is on its way. */
	#sending: Promise<void> | undefined;
	#onTaken: (() => void) | undefined;

	constructor(response: HttpResponse, options: ResultOutputOptions) {
		this.#response = response;
		this.#options = options;
		this.#hold = options.hold;
		if (options.method !== "none") this.#encoder = newEncoder(options.method, options.level);
	}

	/** The value of `Content-Encoding`, if the body is compressed. */
	get encoding(): string | undefined {
		return this.#encoder && contentEncodingOf(this.#options.method);
	}

	/** Sends bytes; they must not be changed any more. */
	async write(bytes: Uint8Array): Promise<void> {
		if (bytes.length === 0) return;
		const hold = this.#hold;
		if (!hold) return this.#pass(bytes);
		this.#held.push(bytes);
		this.#heldSize += bytes.length;
		if (this.#heldSize <= hold.size) return;
		if (hold.rest === "send") return this.#release();
		if (!hold.storage) return;
		this.#heldFile ??= hold.storage.open("Unknown");
		this.#heldFile.append(joinBytes(this.#held.splice(0)));
		this.#heldFileSize += this.#heldSize;
		this.#heldSize = 0;
	}

	/** Lets go of what was held back. */
	async #release(): Promise<void> {
		this.#hold = undefined;
		for (let at = 0; at < this.#heldFileSize; at += BATCH) {
			const file = this.#heldFile;
			// It is closed when nobody wants the answer any more.
			if (!file) return;
			await this.#pass(file.read(at, BATCH));
		}
		this.#closeFile();
		await this.#pass(joinBytes(this.#held.splice(0)));
	}

	#closeFile(): void {
		this.#heldFile?.close();
		this.#heldFile = undefined;
	}

	/**
	 * Small parts are gathered, since each one that is compressed alone costs time and space, but only as long as the query goes on without a
	 * rest. The query goes on while its last rows are compressed.
	 */
	async #pass(bytes: Uint8Array): Promise<void> {
		if (!this.#encoder && !this.#options.blocks) return void (await this.#response.write(bytes));
		this.#waiting.push(bytes);
		this.#waitingSize += bytes.length;
		if (!this.#sending) {
			this.#sending = this.#sendWaiting();
			// Whoever waits for it hears of the error.
			this.#sending.catch(() => {});
		}
		if (this.#waitingSize < BATCH) return;
		const taken = new Promise<void>((resolve) => {
			this.#onTaken = resolve;
		});
		await Promise.race([taken, this.#sending]);
	}

	async #sendWaiting(): Promise<void> {
		await new Promise<void>((resolve) => setImmediate(resolve));
		while (this.#waitingSize > 0) {
			const bytes = joinBytes(this.#waiting.splice(0));
			this.#waitingSize = 0;
			this.#onTaken?.();
			await this.#response.write(await this.#encode(bytes));
		}
		this.#sending = undefined;
	}

	#encode(bytes: Uint8Array): Promise<Uint8Array> | Uint8Array {
		const { blocks } = this.#options;
		const packed = blocks ? joinBytes([blocks.push(bytes), blocks.finish()]) : bytes;
		return this.#encoder ? this.#encoder.push(packed) : packed;
	}

	/** Waits until all that was not held back is sent. */
	async settle(): Promise<void> {
		await this.#sending;
	}

	/** Throws away what was not sent yet, because there will be an error instead. */
	discard(): void {
		this.#held = [];
		this.#hold = undefined;
		this.#closeFile();
	}

	/** Sends the rest and ends the answer. */
	async end(): Promise<void> {
		if (this.#hold) await this.#release();
		await this.settle();
		if (this.#encoder && this.#response.hasStarted) await this.#response.write(await this.#encoder.finish());
		this.#response.end();
	}
}
