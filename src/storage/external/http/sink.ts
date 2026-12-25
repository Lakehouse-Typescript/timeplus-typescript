import { Block, type Header } from "../../../common/block.ts";
import { encodeUtf8 } from "../../../common/bstr.ts";
import { ByteReader } from "../../../common/bytes.ts";
import { type CompressionMethod, type CompressionOptions, compress, contentEncodingOf } from "../../../common/compression/index.ts";
import { DbError } from "../../../common/errors.ts";
import { contentTypeOf } from "../../../formats/registry.ts";
import type { Chunk } from "../../../processors/chunk.ts";
import type { FormatSettings } from "../../../serialization/index.ts";
import { readJsonBrackets } from "../../../serialization/read-text.ts";
import { type HttpHeaders, send, type WebAccess } from "../../http.ts";
import type { Sink } from "../../table.ts";
import { MessageOutput } from "../message-output.ts";

/** When a request has enough rows. */
export interface Batching {
	readonly rows: number;
	readonly bytes: number;
	/** Milliseconds after which the next rows go into another request. */
	readonly wait: number;
}

export interface HttpSinkOptions {
	readonly header: Header;
	readonly web: WebAccess | undefined;
	readonly url: string;
	readonly method: string;
	readonly headers: HttpHeaders;
	readonly format: string;
	readonly settings: FormatSettings;
	readonly compression: CompressionMethod;
	readonly compressionOptions: CompressionOptions;
	readonly isChunked: boolean;
	readonly batching: Batching;
	/** Seconds to wait for a connection, and for an answer. */
	readonly connectTimeout: number;
	readonly timeout: number;
}

/** Throws if some rows were not taken: the answer to a request for many rows is a good one even then. */
function checkBulkAnswer(answer: Uint8Array): void {
	const reader = new ByteReader(answer);
	readJsonBrackets(reader, "{".charCodeAt(0), true);
	const { errors, items } = JSON.parse(new TextDecoder().decode(answer.subarray(0, reader.position)));
	if (errors !== true) return;
	const failed = (items as { create?: { status: number } }[]).flatMap(({ create }) => (create && create.status >= 300 ? [create] : []));
	if (failed.length === 0) return;
	const texts = failed.map((create) => encodeUtf8(JSON.stringify(create)));
	throw new DbError("OPENSEARCH_ERROR", `Bulk ingestion returned errors: ${texts.join(",")}`);
}

/** Sends rows as the bodies of requests. */
export class HttpSink implements Sink {
	readonly header: Header;
	readonly #options: HttpSinkOptions;
	readonly #output: MessageOutput;
	readonly #headers = new Headers();
	#since = performance.now();

	constructor(options: HttpSinkOptions) {
		const { header, format, settings, batching, headers, isChunked, compression } = options;
		this.header = header;
		this.#options = options;
		this.#output = new MessageOutput(header, format, settings, { ...batching, gathers: true });
		for (const [name, value] of headers) this.#headers.append(name, value);
		if (isChunked && !headers.some(([name]) => name === "Content-Type")) {
			this.#headers.set("Content-Type", contentTypeOf(format, header, settings));
		}
		const encoding = contentEncodingOf(compression);
		if (encoding) this.#headers.set("Content-Encoding", encoding);
	}

	readonly #send = async (message: Uint8Array): Promise<void> => {
		const { url, compression, compressionOptions, format, web, method, isChunked, connectTimeout, timeout } = this.#options;
		const body = compression === "none" ? message : compress(compression, message, compressionOptions);
		const answer = await send(url, body, { web, method, isChunked, connectTimeout, timeout, headers: this.#headers });
		if (format === "OpenSearch") checkBulkAnswer(answer);
	};

	async write({ columns, rows }: Chunk): Promise<void> {
		if (performance.now() - this.#since >= this.#options.batching.wait) await this.flush();
		if (rows === 0) return;
		const block = new Block(
			this.header.map((column, i) => ({ ...column, column: columns[i]!.full() })),
			rows,
		);
		await this.#output.write(block, this.#send);
	}

	async flush(): Promise<void> {
		await this.#output.flush(this.#send);
		this.#since = performance.now();
	}

	async finish(): Promise<void> {
		await this.#output.flush(this.#send);
	}

	abort(): void {}
}
