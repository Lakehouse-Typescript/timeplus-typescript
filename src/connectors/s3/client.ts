import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import type { EventCounters } from "../../common/counters.ts";
import { DbError } from "../../common/errors.ts";
import { digest, md5 } from "../../common/hash/digest.ts";
import type { Throttler } from "../../common/throttler.ts";
import { Backoff } from "../timing.ts";
import { elementsOf, readError, readPage, S3Error, type S3Object, type S3Page, textOf } from "./answers.ts";
import { regionOf, type S3Location } from "./location.ts";
import { type AwsCredentials, encodePath, encodeQuery, hashBody, type RequestToSign, signHeaders, unsignedPayload } from "./signature.ts";
import { S3Upload, type UploadOptions } from "./upload.ts";

/** Reads and writes objects on servers that speak the protocol of Amazon S3. Keys are byte strings, not encoded. */

export type S3Headers = readonly (readonly [name: string, value: string])[];

export interface S3Options {
	/** Must also reach servers with certificates of their own, if there are such. */
	readonly fetch: typeof fetch;
	readonly location: Pick<S3Location, "endpoint" | "bucket" | "isVirtualHosted">;
	/** Found out from the name of the host, or from what the server says, if it is left out. */
	readonly region?: string | undefined;
	/** Without them, requests are not signed. */
	readonly credentials?: AwsCredentials | (() => Promise<AwsCredentials | undefined>) | undefined;
	/** The value of the header `Authorization` for services that want no signature. */
	readonly authorization?: (() => Promise<string>) | undefined;
	/** Sent with all requests. */
	readonly headers?: S3Headers | undefined;
	/** Sent when an object is made, such as those for encryption. */
	readonly headersForNew?: S3Headers | undefined;
	/** How often a request is tried again that may work the next time. */
	readonly retries?: number | undefined;
	/** How often it is tried in all to read an object, or a part of it, each time with all of the `retries`. */
	readonly readTries?: number | undefined;
	/** How often it is tried to write an object if the server says that there is none of the name, as some do. */
	readonly writeTries?: number | undefined;
	/** Asked before each request that reads, and before each one that writes. */
	readonly limits?: S3Limits | undefined;
	/** Milliseconds that a server may say nothing. */
	readonly timeout?: number | undefined;
}

export interface S3Limits {
	/** For requests. */
	readonly get?: Throttler | undefined;
	readonly put?: Throttler | undefined;
	/** For the bytes of objects. */
	readonly read?: Throttler | undefined;
	readonly write?: Throttler | undefined;
	readonly counters?: EventCounters | undefined;
}

/** A part of an object, from `start` up to but without `end`. */
export interface S3Range {
	readonly start?: number | undefined;
	readonly end?: number | undefined;
}

export interface Stoppable {
	/** Ends the request at once, also while it waits for another try. */
	readonly signal?: AbortSignal | undefined;
}

export interface NewObject extends Stoppable {
	readonly contentType?: string | undefined;
	readonly headers?: S3Headers | undefined;
}

export interface S3CopyOptions extends NewObject {
	readonly size?: number | undefined;
	/** The bucket with the old object, if it is another one. */
	readonly source?: S3Client | undefined;
}

export interface S3ObjectWithAttributes extends S3Object {
	/** Texts that whoever wrote the object has given it. */
	readonly attributes: Readonly<Record<string, string>>;
}

export interface ListOptions extends Stoppable {
	/** Names that go on after it are not listed one by one: they give a folder. */
	readonly delimiter?: string | undefined;
	readonly startAfter?: string | undefined;
	/** So many objects in a page at most. */
	readonly most?: number | undefined;
}

interface S3Request extends Stoppable {
	readonly method: string;
	readonly key?: string;
	readonly query?: RequestToSign["query"];
	readonly headers?: S3Headers;
	readonly body?: Uint8Array;
}

/** An error that says itself what is wrong. Trying again does not help. */
const isKnown = (error: unknown): error is S3Error | DbError => error instanceof S3Error || error instanceof DbError;

/** Headers with attributes start like this. */
const attribute = /^x-(amz|goog)-meta-/;

/** The server will say the same the next time. */
const lasting: ReadonlySet<string> = new Set([
	"NoSuchKey",
	"AccessDenied",
	"InvalidAccessKeyId",
	"SignatureDoesNotMatch",
	"NoSuchUpload",
	"NoSuchBucket",
]);

export const isLasting = ({ code }: S3Error): boolean => lasting.has(code);

const passing: ReadonlySet<string> = new Set(["RequestTimeout", "SlowDown", "Throttling", "ThrottlingException", "InternalError"]);
const mostMoves = 3;
const largestCopy = 5 * 2 ** 30;
/** So many objects are deleted with one request. */
const mostDeleted = 1000;

export class S3Client {
	readonly #options: S3Options;
	#endpoint: string;
	#region: string | undefined;

	constructor(options: S3Options) {
		this.#options = options;
		this.#endpoint = options.location.endpoint;
		this.#region = options.region || undefined;
	}

	get bucket(): string {
		return this.#options.location.bucket;
	}

	/** The same service with another bucket. */
	ofBucket(bucket: string): S3Client {
		return new S3Client({ ...this.#options, location: { ...this.#options.location, bucket } });
	}

	/** The objects whose keys start with `prefix`, in the order of their keys, a page at a time. */
	async *list(prefix = "", { delimiter, startAfter, most, signal }: ListOptions = {}): AsyncGenerator<S3Page> {
		const query: [string, string][] = [
			["list-type", "2"],
			["encoding-type", "url"],
			["prefix", prefix],
		];
		if (delimiter) query.push(["delimiter", delimiter]);
		if (startAfter) query.push(["start-after", startAfter]);
		if (most) query.push(["max-keys", String(most)]);
		const seen = new Set<string>();
		for (let next: string | undefined; ; ) {
			const own: [string, string][] = next === undefined ? [] : [["continuation-token", next]];
			const page = readPage(await this.#body({ method: "GET", query: [...query, ...own], signal }));
			if (page.next !== undefined) {
				if (seen.has(page.next)) throw new S3Error(200, "InvalidResponse", "The listing repeated a continuation token");
				seen.add(page.next);
			}
			yield page;
			next = page.next;
			if (next === undefined) return;
		}
	}

	/** What is known of an object; nothing if it does not exist. */
	async head(key: string, { signal }: Stoppable = {}): Promise<S3ObjectWithAttributes | undefined> {
		try {
			const { headers } = await this.#send({ method: "HEAD", key, signal });
			return {
				key,
				size: Number(headers.get("content-length") ?? 0),
				modified: Date.parse(headers.get("last-modified") ?? "") || 0,
				etag: headers.get("etag") ?? "",
				attributes: Object.fromEntries(
					[...headers].flatMap(([name, value]) => (attribute.test(name) ? [[name.replace(attribute, ""), value]] : [])),
				),
			};
		} catch (error) {
			if (error instanceof S3Error && error.status === 404 && error.code !== "NoSuchBucket") return undefined;
			throw error;
		}
	}

	async hasBucket({ signal }: Stoppable = {}): Promise<boolean> {
		try {
			await this.#send({ method: "HEAD", signal });
			return true;
		} catch (error) {
			if (error instanceof S3Error && error.status === 404) return false;
			throw error;
		}
	}

	async get(key: string, { start = 0, end, signal }: S3Range & Stoppable = {}): Promise<Uint8Array> {
		if (end !== undefined && end <= start) return new Uint8Array();
		const chunks: Uint8Array[] = [];
		let size = 0;
		for await (const value of await this.open(key, { start, end, signal })) {
			// Transports can reuse the same buffer for the next read.
			chunks.push(new Uint8Array(value));
			size += value.length;
		}
		if (chunks.length === 1) return chunks[0]!;
		const all = new Uint8Array(size);
		let at = 0;
		for (const chunk of chunks) {
			all.set(chunk, at);
			at += chunk.length;
		}
		return all;
	}

	/** Reads an object piece by piece. If the connection breaks, it goes on where it was, unless the object has changed. */
	async open(key: string, { start = 0, end, signal: caller }: S3Range & Stoppable = {}): Promise<ReadableStream<Uint8Array>> {
		const stop = new AbortController();
		const signal = caller ? AbortSignal.any([caller, stop.signal]) : stop.signal;
		let at = start;
		let skipped = 0;
		let etag: string | null = null;
		/** What the server has said of the length, so that an answer that is too short is noticed. */
		let last = end;
		const ask = async (): Promise<ReadableStreamDefaultReader<Uint8Array> | undefined> => {
			const headers: [string, string][] = at > 0 || end !== undefined ? [["range", `bytes=${at}-${end === undefined ? "" : end - 1}`]] : [];
			if (etag) headers.push(["if-match", etag]);
			const answer = await this.#send({ method: "GET", key, headers, signal });
			etag ??= answer.headers.get("etag");
			const length = answer.headers.get("content-length");
			// A server that does not know ranges sends everything.
			skipped = answer.status === 200 ? at : 0;
			if (length !== null && !answer.headers.has("content-encoding")) {
				const until = at - skipped + Number(length);
				last = end === undefined ? until : Math.min(end, until);
			}
			if (signal.aborted) {
				void answer.body?.cancel(signal.reason).catch(() => {});
				signal.throwIfAborted();
			}
			return answer.body?.getReader();
		};
		const { readTries, limits } = this.#options;
		const most = readTries ?? this.#retries + 1;
		let failures = 0;
		/** Bytes since the last failure that was forgotten. A broken connection every few bytes is no progress. */
		let progress = 0;
		const backoff = this.#newBackoff();
		const askAgain = async (cause?: unknown): ReturnType<typeof ask> => {
			for (let error = cause; ; ) {
				if (error !== undefined) {
					const isFinal = error instanceof S3Error ? isLasting(error) : error instanceof DbError;
					if (signal?.aborted || isFinal || ++failures >= most) throw this.#failure(error, signal);
					await pause(backoff.next(), signal);
				}
				try {
					return await ask();
				} catch (problem) {
					if (readTries === undefined) throw problem;
					error = problem;
				}
			}
		};
		let reader = await askAgain();
		const release = (reason?: unknown): void => {
			if (!reader) return;
			void reader.cancel(reason).catch(() => {});
			reader.releaseLock();
			reader = undefined;
		};
		const abort = (): void => release(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) abort();
		return new ReadableStream<Uint8Array>(
			{
				pull: async (controller) => {
					try {
						while (reader && (last === undefined || at < last)) {
							try {
								const { done, value } = await this.#inTime(reader.read());
								signal.throwIfAborted();
								if (done && last !== undefined && at < last) throw new Error(`The answer ends after ${at} of ${last} bytes`);
								if (done) break;
								if (skipped >= value.length) {
									skipped -= value.length;
									continue;
								}
								const piece = value.subarray(skipped, last === undefined ? undefined : skipped + last - at);
								skipped = 0;
								await limits?.read?.pass(piece.length, limits.counters, signal);
								signal.throwIfAborted();
								at += piece.length;
								progress += piece.length;
								if (progress >= 2 ** 20) failures = progress = 0;
								controller.enqueue(piece);
								if (last === undefined || at < last) return;
							} catch (error) {
								release(error);
								reader = await askAgain(error);
							}
						}
						signal.throwIfAborted();
						controller.close();
						release();
					} finally {
						if (!reader) signal.removeEventListener("abort", abort);
					}
				},
				cancel: (reason) => stop.abort(reason),
			},
			{ highWaterMark: 0 },
		);
	}

	async put(key: string, bytes: Uint8Array, options: NewObject = {}): Promise<void> {
		const request = { method: "PUT", key, body: bytes, headers: this.#headersOf(options), signal: options.signal };
		await this.#waitToWrite(bytes, options.signal);
		await this.#write(request, "Single part");
	}

	/** Some servers say that a key is not there when it is to be written. */
	async #write(request: S3Request, kind: string): Promise<void> {
		const tries = Math.max(1, this.#options.writeTries ?? 4);
		for (let i = 0; i < tries; i++) {
			try {
				await this.#body(request);
				return;
			} catch (error) {
				if (!(error instanceof S3Error) || error.code !== "NoSuchKey") throw error;
			}
		}
		const place = `Key: ${request.key}, Bucket: ${this.bucket}`;
		throw new DbError("S3_ERROR", `Message: ${kind} upload failed with NO_SUCH_KEY error, retries ${tries}, ${place}`);
	}

	/** Writes an object whose size is not known yet. It is there after `finish`. */
	upload(key: string, options: UploadOptions = {}): S3Upload {
		return new S3Upload(this, key, options);
	}

	/** Copies an object within the bucket, or from another one of the same service. */
	async copy(from: string, to: string, options: S3CopyOptions = {}): Promise<void> {
		const { signal, source: other = this } = options;
		const size = options.size ?? (await other.head(from, { signal }))?.size;
		if (size === undefined) throw new S3Error(404, "NoSuchKey", "The specified key does not exist.");
		const source: S3Headers = [["x-amz-copy-source", encodePath(`/${other.bucket}/${from}`)]];
		if (size <= largestCopy) {
			await this.#body({ method: "PUT", key: to, headers: [...source, ...this.#headersOf(options)], signal });
			return;
		}
		const upload = await this.startParts(to, options);
		try {
			const etags: string[] = [];
			for (let start = 0; start < size; start += largestCopy) {
				const range = `bytes=${start}-${Math.min(size, start + largestCopy) - 1}`;
				const query = [
					["partNumber", String(etags.length + 1)],
					["uploadId", upload],
				] as const;
				const headers: S3Headers = [...source, ["x-amz-copy-source-range", range]];
				const answer = await this.#body({ method: "PUT", key: to, query, headers, signal });
				etags.push(textOf(bytesToString(answer), "ETag") ?? "");
			}
			await this.finishParts(to, upload, etags, options);
		} catch (error) {
			await this.dropParts(to, upload).catch(() => {});
			throw error;
		}
	}

	/** Nothing happens if there is no such object. */
	async delete(key: string, { signal }: Stoppable = {}): Promise<void> {
		try {
			await this.#body({ method: "DELETE", key, signal });
		} catch (error) {
			if (!(error instanceof S3Error) || error.status !== 404 || error.code === "NoSuchBucket") throw error;
		}
	}

	async deleteMany(keys: readonly string[], options: Stoppable = {}): Promise<void> {
		for (let i = 0; i < keys.length; i += mostDeleted) {
			const some = keys.slice(i, i + mostDeleted);
			const [odd, fine] = [some.filter(isOdd), some.filter((key) => !isOdd(key))];
			if (!(await this.#deleteTogether(fine, options))) odd.push(...fine);
			for (const key of odd) await this.delete(key, options);
		}
	}

	/** Returns false if the server cannot do that. */
	async #deleteTogether(keys: readonly string[], { signal }: Stoppable): Promise<boolean> {
		if (keys.length === 0) return true;
		const entries = keys.map((key) => `<Object><Key>${escapeXml(key)}</Key></Object>`).join("");
		const body = stringToBytes(`<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>true</Quiet>${entries}</Delete>`);
		const headers: S3Headers = [
			["content-type", "application/xml"],
			["content-md5", btoa(bytesToString(digest(md5, body)))],
		];
		try {
			const answer = bytesToString(await this.#body({ method: "POST", query: [["delete", ""]], headers, body, signal }));
			for (const entry of elementsOf(answer, "Error")) {
				const code = textOf(entry, "Code") ?? "";
				if (code !== "NoSuchKey") throw new S3Error(200, code, `${textOf(entry, "Message") ?? ""} (key ${textOf(entry, "Key") ?? ""})`);
			}
			return true;
		} catch (error) {
			if (error instanceof S3Error && ["InvalidRequest", "InvalidArgument", "NotImplemented"].includes(error.code)) return false;
			throw error;
		}
	}

	/** Starts an object that is sent in parts, and returns its name there. */
	async startParts(key: string, options: NewObject = {}): Promise<string> {
		const headers = this.#headersOf(options);
		const answer = await this.#body({ method: "POST", key, query: [["uploads", ""]], headers, signal: options.signal });
		const id = textOf(bytesToString(answer), "UploadId");
		if (!id) throw new S3Error(200, "InvalidResponse", "The server has not given an id for the upload");
		return id;
	}

	/** Sends a part, the first of which has the number 1, and returns its tag. All but the last need 5 MiB at least. */
	async putPart(key: string, upload: string, part: number, bytes: Uint8Array, { signal }: Stoppable = {}): Promise<string> {
		const query = [
			["partNumber", String(part)],
			["uploadId", upload],
		] as const;
		await this.#waitToWrite(bytes, signal);
		const { headers, body } = await this.#send({ method: "PUT", key, query, body: bytes, signal });
		void body?.cancel().catch(() => {});
		return headers.get("etag") ?? "";
	}

	async finishParts(key: string, upload: string, etags: readonly string[], { signal }: Stoppable = {}): Promise<void> {
		const parts = etags.map((etag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${escapeXml(etag)}</ETag></Part>`).join("");
		const text = `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${parts}</CompleteMultipartUpload>`;
		const headers: S3Headers = [["content-type", "application/xml"]];
		await this.#write({ method: "POST", key, query: [["uploadId", upload]], headers, body: stringToBytes(text), signal }, "Multipart");
	}

	/** Gives up an object that is sent in parts. */
	async dropParts(key: string, upload: string): Promise<void> {
		await this.#body({ method: "DELETE", key, query: [["uploadId", upload]] });
	}

	#headersOf({ contentType, headers = [] }: NewObject): S3Headers {
		return [...(contentType ? [["content-type", contentType] as const] : []), ...(this.#options.headersForNew ?? []), ...headers];
	}

	get #retries(): number {
		return this.#options.retries ?? 10;
	}

	#newBackoff(): Backoff {
		return new Backoff(50, 5000);
	}

	/** Sends a request and reads its answer. Some answers begin well and end with an error. */
	async #body(request: S3Request): Promise<Uint8Array> {
		const backoff = this.#newBackoff();
		for (let failures = 0; ; failures++) {
			let error: unknown;
			try {
				const body = new Uint8Array(await this.#inTime((await this.#send(request)).arrayBuffer()));
				if (request.method === "GET" || !/^(\s|<\?[^>]*>)*<Error[\s>]/.test(bytesToString(body, 0, Math.min(body.length, 256))))
					return body;
				error = readError(200, "", body);
				if (!passing.has((error as S3Error).code)) throw error;
			} catch (cause) {
				if (isKnown(cause) || request.signal?.aborted) throw cause;
				error = cause;
			}
			if (failures >= this.#retries) throw this.#failure(error, request.signal);
			await pause(backoff.next(), request.signal);
		}
	}

	#inTime<Value>(work: Promise<Value>, extra = 0, signal?: AbortSignal): Promise<Value> {
		const { timeout = 30_000 } = this.#options;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let abort: () => void;
		return new Promise<Value>((done, failed) => {
			timer = setTimeout(() => failed(new Error("Timeout")), timeout + extra);
			abort = () => failed(signal!.reason);
			if (signal?.aborted) abort();
			else signal?.addEventListener("abort", abort, { once: true });
			work.then(done, failed);
		}).finally(() => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
		});
	}

	/** Sends a request until there is an answer that is worth something. */
	async #send(request: S3Request): Promise<Response> {
		const { signal, body } = request;
		const backoff = this.#newBackoff();
		let moves = 0;
		for (let failures = 0; ; ) {
			let error: S3Error;
			const stop = new AbortController();
			try {
				signal?.throwIfAborted();
				await this.#wait(request);
				// Large bodies need their time.
				const answer = await this.#inTime(
					this.#fetch(request, signal ? AbortSignal.any([signal, stop.signal]) : stop.signal),
					(body?.length ?? 0) / 1000,
					signal,
				);
				if (answer.ok) return answer;
				error = readError(answer.status, answer.statusText, new Uint8Array(await this.#inTime(answer.arrayBuffer())));
				if (moves < mostMoves && this.#move(answer, error)) {
					moves++;
					continue;
				}
				const isPassing = error.status >= 500 ? error.status !== 501 : error.status === 429 || passing.has(error.code);
				if (!isPassing || failures++ >= this.#retries) throw error;
			} catch (cause) {
				stop.abort();
				if (isKnown(cause) || signal?.aborted || failures++ >= this.#retries) throw this.#failure(cause, signal);
			}
			await pause(backoff.next(), signal);
		}
	}

	/** Waits as long as the limits want it. */
	async #wait({ method, signal }: S3Request): Promise<void> {
		const { get, put, counters } = this.#options.limits ?? {};
		if (method !== "DELETE") await (method === "GET" || method === "HEAD" ? get : put)?.pass(1, counters, signal);
	}

	async #waitToWrite(bytes: Uint8Array, signal: AbortSignal | undefined): Promise<void> {
		const { write, counters } = this.#options.limits ?? {};
		await write?.pass(bytes.length, counters, signal);
	}

	#failure(cause: unknown, signal: AbortSignal | undefined): Error {
		if (signal?.aborted) return signal.reason as Error;
		if (isKnown(cause)) return cause;
		const { message, cause: inner } = cause as Error;
		const reason = (inner as Error | undefined)?.message || message;
		return new S3Error(0, "NetworkError", reason, { cause });
	}

	/** Remembers that a bucket is in another region or place than thought. Returns false if the answer does not say so. */
	#move({ status, headers }: Response, error: S3Error): boolean {
		const region = headers.get("x-amz-bucket-region") ?? error.region;
		const place = status === 307 || status === 301 || status === 302 ? headers.get("location") : null;
		if (region && region !== this.#regionNow) {
			this.#region = region;
			if (/^https?:\/\/s3[.-][a-z0-9.-]*amazonaws\.com$/.test(this.#endpoint)) this.#endpoint = `https://s3.${region}.amazonaws.com`;
			return true;
		}
		if (!place) return false;
		const { protocol, host } = new URL(place, this.#endpoint);
		const prefix = `${this.bucket}.`;
		const endpoint = `${protocol}//${this.#options.location.isVirtualHosted && host.startsWith(prefix) ? host.slice(prefix.length) : host}`;
		if (endpoint === this.#endpoint) return false;
		this.#endpoint = endpoint;
		return true;
	}

	get #regionNow(): string {
		return this.#region ?? regionOf(this.#endpoint) ?? "us-east-1";
	}

	async #fetch({ method, key = "", query = [], headers = [], body }: S3Request, signal: AbortSignal): Promise<Response> {
		const { fetch, location, credentials, authorization, headers: always = [] } = this.#options;
		const { bucket, isVirtualHosted } = location;
		// Addresses cannot have such parts: `a/../b` would be `b`.
		if (/(^|\/)\.{1,2}(\/|$)/.test(key)) throw new S3Error(0, "InvalidKey", `The key cannot be sent: ${key}`);
		const { protocol, host: place } = new URL(this.#endpoint);
		const host = isVirtualHosted ? `${bucket}.${place}` : place;
		const path = isVirtualHosted ? `/${key}` : key === "" ? `/${bucket}` : `/${bucket}/${key}`;
		const own: [string, string][] = [...always, ...headers].map(([name, value]) => [name.toLowerCase(), value]);
		if (authorization) own.push(["authorization", await authorization()]);
		const keys = typeof credentials === "function" ? await credentials() : credentials;
		if (keys) {
			const payload = protocol === "https:" ? unsignedPayload : await hashBody(body ?? new Uint8Array());
			const signed = own.filter(([name]) => name.startsWith("x-amz-"));
			own.push(...signHeaders({ method, host, path, query }, signed, payload, keys, { region: this.#regionNow, service: "s3" }));
		}
		const search = query.length > 0 ? `?${encodeQuery(query)}` : "";
		signal.throwIfAborted();
		const response = await fetch(`${protocol}//${host}${encodePath(path)}${search}`, {
			method,
			headers: own,
			redirect: "manual",
			signal,
			...(body && { body: body as Uint8Array<ArrayBuffer> }),
		});
		if (signal.aborted) {
			void response.body?.cancel(signal.reason).catch(() => {});
			signal.throwIfAborted();
		}
		return response;
	}
}

/** XML cannot hold all letters. */
const isOdd = (key: string): boolean => Array.from(key).some((letter) => letter < " ");

const escapeXml = (text: string): string =>
	text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** Waits, but not longer than until it is stopped. */
function pause(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((done, failed) => {
		const stop = (): void => {
			clearTimeout(timer);
			failed(signal!.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", stop);
			done();
		}, milliseconds);
		if (signal?.aborted) stop();
		else signal?.addEventListener("abort", stop, { once: true });
	});
}

export { S3Error, type S3Object, type S3Page };
