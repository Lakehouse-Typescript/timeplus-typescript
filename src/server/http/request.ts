import { DbError, SystemError } from "../../common/errors.ts";
import type { ByteInput } from "../wire/byte-input.ts";

/** Something that is no HTTP request. The client gets the status 400 and the connection ends. */
export class BadRequest extends Error {}

export interface RequestLimits {
	readonly uriSize: number;
	readonly fields: number;
	readonly fieldNameSize: number;
	readonly fieldValueSize: number;
}

const LF = 10;
const MAX_METHOD_SIZE = 32;
const MAX_VERSION_SIZE = 8;

const isSpace = (byte: number): boolean => byte === 32 || (byte >= 9 && byte <= 13);

/**
 * Reads a word and the white space in front of it, wherever lines end. A word that is too long is an error at once, so that clients of
 * other protocols do not wait for the end of a line.
 */
async function readWord(input: ByteInput, limit: number, tooLong: string): Promise<string> {
	let word = "";
	for (;;) {
		if (!(await input.wait(1))) throw new BadRequest("Field is invalid");
		const { bytes, position } = input.reader();
		const end = position + input.available;
		let from = position;
		if (word === "") while (from < end && isSpace(bytes[from]!)) from++;
		let to = from;
		while (to < end && !isSpace(bytes[to]!)) to++;
		word += Buffer.from(bytes.buffer, bytes.byteOffset + from, to - from).toString("latin1");
		if (word.length > limit) throw new BadRequest(tooLong);
		input.skip(to - position);
		if (to < end && word !== "") return word;
	}
}

/** Reads up to the end of a line, which is not part of the text. */
async function readLine(input: ByteInput, limit: number, tooLong: string): Promise<string> {
	let line = "";
	for (;;) {
		if (!(await input.wait(1))) throw new BadRequest("Field is invalid");
		const reader = input.reader();
		const { bytes, position } = reader;
		const end = bytes.indexOf(LF, position);
		const isHere = end >= 0 && end < position + input.available;
		const size = isHere ? end - position : input.available;
		if (line.length + size > limit) throw new BadRequest(tooLong);
		line += Buffer.from(bytes.buffer, bytes.byteOffset + position, size).toString("latin1");
		input.skip(isHere ? size + 1 : size);
		if (isHere) return line.endsWith("\r") ? line.slice(0, -1) : line;
	}
}

/** Header fields up to the empty line, in the order in which they came. */
export async function readHeaders(input: ByteInput, limits: RequestLimits): Promise<Headers> {
	const headers = new Headers();
	for (;;) {
		const line = await readLine(input, limits.fieldNameSize + limits.fieldValueSize, "Field value is too long");
		if (line === "") return headers;
		headers.addLine(line, limits);
	}
}

/** Header fields; the case of the names does not matter. If a name stands twice, the first one counts. */
export class Headers {
	readonly #fields: (readonly [name: string, value: string])[] = [];

	addLine(line: string, limits: RequestLimits): void {
		const colon = line.indexOf(":");
		const name = line.slice(0, Math.max(colon, 0));
		if (colon < 0 || /\s/.test(name)) throw new BadRequest(`Field name is invalid or no colon found: "${line.split(/\s/)[0]}"`);
		if (name === "") throw new BadRequest("Field name is empty");
		if (name.length > limits.fieldNameSize) throw new BadRequest("Field name is too long");
		if (this.#fields.length > limits.fields) throw new BadRequest("Too many header fields");
		this.#fields.push([name.toLowerCase(), line.slice(colon + 1).trim()]);
	}

	get(name: string): string | undefined {
		return this.#fields.find(([own]) => own === name)?.[1];
	}

	/** The first of several names that is there. */
	first(...names: readonly string[]): string {
		for (const name of names) {
			const value = this.get(name);
			if (value !== undefined) return value;
		}
		return "";
	}

	/** How often a name is there. */
	count(name: string): number {
		return this.#fields.filter(([own]) => own === name).length;
	}
}

/** The bytes behind the header of a request. They are read once, by whoever wants them. */
export class RequestBody implements AsyncIterable<Uint8Array> {
	readonly #input: ByteInput;
	readonly #isChunked: boolean;
	/** Bytes of the body, or of its chunk, that were not read yet. */
	#left: number;
	#isDone: boolean;
	#isFirstChunk = true;

	constructor(input: ByteInput, size: number | "chunked") {
		this.#input = input;
		this.#isChunked = size === "chunked";
		this.#left = size === "chunked" ? 0 : size;
		this.#isDone = size === 0;
	}

	/** True once every byte was read. */
	get isDone(): boolean {
		return this.#isDone;
	}

	/** The next bytes, or nothing at the end. */
	async next(): Promise<Uint8Array | undefined> {
		if (this.#isDone) return undefined;
		if (this.#left === 0 && !(await this.#nextChunk())) return undefined;
		const input = this.#input;
		if (!(await input.wait(1))) {
			throw new DbError("ATTEMPT_TO_READ_AFTER_EOF", `Unexpected EOF, got ${this.#left} bytes less than expected in the body of a request`);
		}
		const bytes = await input.take(Math.min(input.available, this.#left));
		this.#left -= bytes.length;
		if (this.#left === 0 && !this.#isChunked) this.#isDone = true;
		return bytes;
	}

	async #nextChunk(): Promise<boolean> {
		if (!this.#isFirstChunk) await readLine(this.#input, 2, "Chunk is too long");
		this.#isFirstChunk = false;
		const text = (await readLine(this.#input, 4096, "Chunk header is too long")).split(";")[0]!.trim();
		if (!/^[0-9a-f]{1,12}$/i.test(text)) throw new DbError("CANNOT_PARSE_INPUT_ASSERTION_FAILED", `Cannot parse HTTP chunk size '${text}'`);
		this.#left = Number.parseInt(text, 16);
		if (this.#left > 0) return true;
		this.#isDone = true;
		// Fields behind the last chunk mean nothing to us.
		while ((await readLine(this.#input, 1 << 16, "Trailer is too long")) !== "");
		return false;
	}

	/** Reads what nobody wants, so that the next request can be found. */
	async drain(): Promise<void> {
		while ((await this.next()) !== undefined);
	}

	async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array, void> {
		for (let bytes = await this.next(); bytes; bytes = await this.next()) yield bytes;
	}
}

export interface HttpRequest {
	readonly method: string;
	/** Path and query, as sent. */
	readonly uri: string;
	readonly path: string;
	/** Behind the question mark, still encoded. */
	readonly query: string;
	readonly version: "HTTP/1.0" | "HTTP/1.1";
	readonly headers: Headers;
	readonly body: RequestBody;
	/** The size of the body was given, in one of the two ways. */
	readonly hasSize: boolean;
	readonly wantsKeepAlive: boolean;
	readonly wantsContinue: boolean;
	readonly address: string;
	readonly port: number;
}

/** Reads the header of a request. Gives nothing if no more requests come. */
export async function readRequest(
	input: ByteInput,
	limits: RequestLimits,
	from: { address: string; port: number },
): Promise<HttpRequest | undefined> {
	// White space may stand in front of a request.
	for (;;) {
		if (!(await input.wait(1))) return undefined;
		if (!isSpace(input.peek()!)) break;
		input.skip(1);
	}
	const method = await readWord(input, MAX_METHOD_SIZE, "HTTP request method invalid or too long");
	const uri = await readWord(input, limits.uriSize, "HTTP request URI invalid or too long");
	const version = await readWord(input, MAX_VERSION_SIZE, "Invalid HTTP version string");
	if (version !== "HTTP/1.1" && version !== "HTTP/1.0") throw new BadRequest(`Invalid HTTP version string: ${version}`);
	await readLine(input, limits.uriSize, "HTTP request URI invalid or too long");
	const headers = await readHeaders(input, limits);
	const isChunked = headers.first("transfer-encoding").toLowerCase() === "chunked";
	const length = headers.get("content-length");
	// Two sizes that disagree are a way to smuggle one request into another.
	if (length !== undefined && (isChunked || headers.count("content-length") > 1 || !/^\d{1,15}$/.test(length))) {
		throw new BadRequest("The size of the body is not clear");
	}
	const connection = headers.first("connection").toLowerCase();
	const [whole = "", ...query] = uri.replace(/#.*$/s, "").split("?");
	return {
		method,
		uri,
		path: whole,
		query: query.join("?"),
		version,
		headers,
		body: new RequestBody(input, isChunked ? "chunked" : Number(length ?? 0)),
		hasSize: isChunked || length !== undefined,
		wantsKeepAlive: version === "HTTP/1.1" && connection !== "close",
		wantsContinue: headers.first("expect").toLowerCase() === "100-continue",
		...from,
	};
}

/** Decodes `%20`. The text is a byte string before and after. */
export function decodeUri(text: string): string {
	if (!text.includes("%")) return text;
	return text.replace(/%(..?)?/gs, (_, digits: string | undefined) => {
		const fail = (reason: string): never => {
			throw new SystemError(0, `Bad URI syntax: URI encoding: ${reason}`);
		};
		if (digits === undefined) return fail(`no hex digit following percent sign: ${text}`);
		if (digits.length < 2) return fail(`two hex digits must follow percent sign: ${text}`);
		if (!/^[0-9a-f]{2}$/i.test(digits)) return fail("not a hex digit");
		return String.fromCharCode(Number.parseInt(digits, 16));
	});
}
