import { DbError, SystemError } from "../../common/errors.ts";
import { joinBytes } from "../../common/compression/index.ts";
import { decodeUri, type RequestBody } from "./request.ts";

export interface FormLimits {
	readonly fields: number;
	readonly nameSize: number;
	readonly valueSize: number;
}

/** The parameters of a request, byte strings all. A name can stand more than once; {@link get} gives the first. */
export class Form implements Iterable<readonly [name: string, value: string]> {
	readonly #fields: (readonly [name: string, value: string])[] = [];
	readonly #limits: FormLimits;

	constructor(query: string, limits: FormLimits) {
		this.#limits = limits;
		if (query === "") return;
		for (const field of query.replace(/&$/, "").split("&")) {
			const equals = field.indexOf("=");
			const decode = (text: string): string => decodeUri(text.replaceAll("+", " "));
			const [name, value] = equals < 0 ? [field, ""] : [field.slice(0, equals), field.slice(equals + 1)];
			this.add(decode(name), decode(value));
		}
	}

	add(name: string, value: string): void {
		const { fields, nameSize, valueSize } = this.#limits;
		if (fields > 0 && this.#fields.length >= fields) throw formError("Too many form fields");
		if (name.length > nameSize) throw formError("Field name too long");
		if (value.length > valueSize) throw formError("Field value too long");
		this.#fields.push([name, value]);
	}

	has(name: string): boolean {
		return this.#fields.some(([own]) => own === name);
	}

	get(name: string): string | undefined {
		return this.#fields.find(([own]) => own === name)?.[1];
	}

	/** A flag is on unless its text starts with `0`. */
	flag(name: string, otherwise = false): boolean {
		const value = this.get(name);
		if (value === undefined) return otherwise;
		if (value === "") throw new DbError("ATTEMPT_TO_READ_AFTER_EOF", "Attempt to read after eof");
		return !value.startsWith("0");
	}

	number(name: string, otherwise: number): number {
		const value = this.get(name);
		if (value === undefined) return otherwise;
		if (value === "") throw new DbError("ATTEMPT_TO_READ_AFTER_EOF", "Attempt to read after eof");
		if (value.startsWith("-")) throw new DbError("CANNOT_PARSE_NUMBER", "Unsigned type must not contain '-' symbol");
		// What stands behind the digits is not looked at.
		return Number(/^\+?\d*/.exec(value)![0]);
	}

	[Symbol.iterator](): Iterator<readonly [name: string, value: string]> {
		return this.#fields[Symbol.iterator]();
	}
}

const formError = (message: string): SystemError => new SystemError(0, `HTML Form Exception: ${message}`);

/** Splits `form-data; name="x"; filename="y"`. */
export function headerParameters(text: string): { value: string; parameters: Map<string, string> } {
	const [value = "", ...rest] = text.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
	const parameters = new Map<string, string>();
	for (const part of rest) {
		const [, name, quoted, plain] = /^\s*([^=\s]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|(.*?))\s*$/s.exec(part) ?? [];
		if (name) parameters.set(name.toLowerCase(), quoted?.replace(/\\(.)/gs, "$1") ?? plain ?? "");
	}
	return { value: value.trim(), parameters };
}

/** One part of a body of the type `multipart/form-data`. */
export interface FormPart {
	readonly name: string;
	/** Parts with one hold data, the others are parameters. */
	readonly fileName: string | undefined;
	/** Has to be read to its end before the next part comes. */
	readonly content: AsyncIterable<Uint8Array>;
}

const MAX_PART_HEADER = 1 << 20;

/** Finds the parts between the lines with the boundary. */
class PartsReader {
	readonly #body: RequestBody;
	readonly #boundary: Buffer;
	#bytes: Buffer = Buffer.alloc(0);

	constructor(body: RequestBody, boundary: string) {
		this.#body = body;
		this.#boundary = Buffer.from(`\r\n--${boundary}`, "latin1");
	}

	async #more(): Promise<boolean> {
		const next = await this.#body.next();
		if (!next) return false;
		const joined = this.#bytes.length === 0 ? next : joinBytes([this.#bytes, next]);
		this.#bytes = Buffer.from(joined.buffer, joined.byteOffset, joined.length);
		return true;
	}

	/** Bytes up to the next boundary, which is passed over. */
	async *#untilBoundary(): AsyncGenerator<Uint8Array, void> {
		const boundary = this.#boundary;
		for (;;) {
			const at = this.#bytes.indexOf(boundary);
			if (at >= 0) {
				if (at > 0) yield this.#bytes.subarray(0, at);
				this.#bytes = this.#bytes.subarray(at + boundary.length);
				return;
			}
			// The last bytes can be the start of a boundary.
			const safe = this.#bytes.length - boundary.length + 1;
			if (safe > 0) {
				yield this.#bytes.subarray(0, safe);
				this.#bytes = this.#bytes.subarray(safe);
			}
			if (!(await this.#more())) {
				if (this.#bytes.length > 0) yield this.#bytes;
				this.#bytes = Buffer.alloc(0);
				return;
			}
		}
	}

	async #line(): Promise<string | undefined> {
		for (;;) {
			const at = this.#bytes.indexOf("\r\n");
			if (at >= 0) {
				const line = this.#bytes.toString("latin1", 0, at);
				this.#bytes = this.#bytes.subarray(at + 2);
				return line;
			}
			if (this.#bytes.length > MAX_PART_HEADER) throw formError("Field value is too long");
			if (!(await this.#more())) return undefined;
		}
	}

	async *read(): AsyncGenerator<FormPart, void> {
		// The first boundary has no line break in front of it.
		this.#bytes = Buffer.from("\r\n");
		for await (const _ of this.#untilBoundary());
		for (;;) {
			const rest = await this.#line();
			if (rest === undefined || rest.startsWith("--")) return;
			let disposition = "";
			for (let line = await this.#line(); line; line = await this.#line()) {
				const [, value] = /^content-disposition:\s*(.*)$/i.exec(line) ?? [];
				if (value !== undefined) disposition = value;
			}
			const { parameters } = headerParameters(disposition);
			// An empty part ends with the line break of its header.
			this.#bytes = Buffer.concat([Buffer.from("\r\n"), this.#bytes]);
			const content = withoutFirst(this.#untilBoundary(), 2);
			yield { name: parameters.get("name") ?? "", fileName: parameters.get("filename"), content };
			for await (const _ of content);
		}
	}
}

async function* withoutFirst(source: AsyncIterable<Uint8Array>, count: number): AsyncGenerator<Uint8Array, void> {
	let left = count;
	for await (const bytes of source) {
		const skipped = Math.min(left, bytes.length);
		left -= skipped;
		if (bytes.length > skipped) yield bytes.subarray(skipped);
	}
}

export function readParts(body: RequestBody, contentType: string): AsyncGenerator<FormPart, void> {
	const boundary = headerParameters(contentType).parameters.get("boundary");
	if (!boundary) throw new SystemError(0, "Not found: boundary");
	return new PartsReader(body, boundary).read();
}

/** All bytes of a part as a byte string. */
export async function partText(part: FormPart, limit: number): Promise<string> {
	const pieces: Uint8Array[] = [];
	let size = 0;
	for await (const piece of part.content) {
		size += piece.length;
		if (size > limit) throw formError("Field value too long");
		pieces.push(piece);
	}
	return Buffer.concat(pieces).toString("latin1");
}
