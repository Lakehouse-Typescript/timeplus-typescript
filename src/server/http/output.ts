import { constants, createBrotliCompress, createDeflate, createGzip, createZstdCompress, type Gzip } from "node:zlib";
import type { ByteTransform } from "../../common/compression/index.ts";
import { type CompressionMethod, contentEncodingOf, joinBytes, newCompressor } from "../../common/compression/index.ts";
import type { HttpResponse } from "./response.ts";

/** What the bytes of a result go through on their way to the client. */

/** Compresses the body as HTTP knows it. What was put in can be sent at once, so rows of a live query do not wait. */
interface BodyEncoder {
	push(bytes: Uint8Array): Promise<Uint8Array> | Uint8Array;
	finish(): Promise<Uint8Array> | Uint8Array;
}

/** Compression by Node.js in another thread. */
class NodeEncoder implements BodyEncoder {
	readonly #stream: Gzip;
	readonly #flushKind: number;
	readonly #ready: Uint8Array[] = [];

	constructor(stream: Gzip, flushKind: number) {
		this.#stream = stream;
		this.#flushKind = flushKind;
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
	const { BROTLI_OPERATION_FLUSH, BROTLI_PARAM_QUALITY, BROTLI_PARAM_LGWIN, Z_SYNC_FLUSH, ZSTD_c_compressionLevel, ZSTD_e_flush } =
		constants;
	switch (method) {
		case "gzip":
			return new NodeEncoder(createGzip({ level }), Z_SYNC_FLUSH);
		case "deflate":
			return new NodeEncoder(createDeflate({ level }) as unknown as Gzip, Z_SYNC_FLUSH);
		case "br": {
			const params = { [BROTLI_PARAM_QUALITY]: level, [BROTLI_PARAM_LGWIN]: 24 };
			return new NodeEncoder(createBrotliCompress({ params }) as unknown as Gzip, BROTLI_OPERATION_FLUSH);
		}
		case "zstd":
			return new NodeEncoder(createZstdCompress({ params: { [ZSTD_c_compressionLevel]: level } }) as unknown as Gzip, ZSTD_e_flush);
		default:
			return newCompressor(method, { level });
	}
}

export interface ResultOutputOptions {
	/** Compression in the way of HTTP. */
	readonly method: CompressionMethod;
	readonly level: number;
	/** Compression in our own blocks, `compress=1`. */
	readonly blocks: ByteTransform | undefined;
	/** Nothing is sent before there are this many bytes; `Infinity` waits for the end. */
	readonly holdBack: number;
}

/** Sends a result. Until the first byte has left, an error can still change the status of the answer. */
export class ResultOutput {
	readonly #response: HttpResponse;
	readonly #options: ResultOutputOptions;
	readonly #encoder: BodyEncoder | undefined;
	#held: Uint8Array[] = [];
	#heldSize = 0;
	#holds: boolean;

	constructor(response: HttpResponse, options: ResultOutputOptions) {
		this.#response = response;
		this.#options = options;
		this.#holds = options.holdBack > 0;
		if (options.method !== "none") this.#encoder = newEncoder(options.method, options.level);
	}

	/** The value of `Content-Encoding`, if the body is compressed. */
	get encoding(): string | undefined {
		return this.#encoder && contentEncodingOf(this.#options.method);
	}

	/** Sends bytes; they must not be changed any more. */
	async write(bytes: Uint8Array): Promise<void> {
		if (bytes.length === 0) return;
		if (this.#holds) {
			this.#held.push(bytes);
			this.#heldSize += bytes.length;
			if (this.#heldSize <= this.#options.holdBack) return;
			await this.#release();
		} else await this.#pass(bytes);
	}

	/** Lets go of what was held back. */
	async #release(): Promise<void> {
		this.#holds = false;
		const held = this.#held;
		this.#held = [];
		await this.#pass(joinBytes(held));
	}

	async #pass(bytes: Uint8Array): Promise<void> {
		const { blocks } = this.#options;
		const packed = blocks ? joinBytes([blocks.push(bytes), blocks.finish()]) : bytes;
		await this.#encode(packed);
	}

	async #encode(bytes: Uint8Array): Promise<void> {
		if (!this.#encoder) return void (await this.#response.write(bytes));
		await this.#response.write(await this.#encoder.push(bytes));
	}

	/** Throws away what was not sent yet, because there will be an error instead. */
	discard(): void {
		this.#held = [];
		this.#holds = false;
	}

	/** Sends the rest and ends the answer. */
	async end(): Promise<void> {
		if (this.#holds) await this.#release();
		if (this.#encoder && this.#response.hasStarted) await this.#response.write(await this.#encoder.finish());
		this.#response.end();
	}
}
