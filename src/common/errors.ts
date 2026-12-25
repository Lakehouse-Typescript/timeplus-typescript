import { type ErrorCodeName, ErrorCodes } from "./error-codes.ts";

/** An error with the number and the name that Proton gives it. */
export class DbError extends Error {
	readonly code: number;
	readonly codeName: ErrorCodeName;
	/** Set for errors in the text of data: says where it stands. Comes last, whatever is added to the message later. */
	place?: string;

	/** `code` may be any number for errors that a query defines itself. */
	constructor(code: ErrorCodeName | number, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "DbError";
		this.codeName = typeof code === "number" ? (errorCodeName(code) ?? ("" as ErrorCodeName)) : code;
		this.code = typeof code === "number" ? code : ErrorCodes[code];
	}

	/** Puts text in front of the message, or behind it with `after`. */
	addMessage(text: string): this {
		this.message = this.message ? `${this.message}: ${text}` : text;
		return this;
	}

	/** The same error once more, for another query. Each can add its own texts. */
	copy(): DbError {
		const copy = new DbError(this.code, this.message);
		return this.place === undefined ? copy : Object.assign(copy, { place: this.place });
	}

	/** The text clients print: `Code: 62. DB::Exception: … (SYNTAX_ERROR)`. */
	display(): string {
		const kind = this.place === undefined ? "Exception" : "ParsingException";
		const text = this.message + (this.place ?? "");
		return `Code: ${this.code}. DB::${kind}: ${text}${/[.!?]$/.test(text) ? "" : "."} (${this.codeName})`;
	}
}

const textErrors: ReadonlySet<string> = new Set(["CANNOT_PARSE_NUMBER", "CANNOT_PARSE_UUID"]);

/** True for errors that Proton throws as a `ParsingException`, which name their place at the end of the text. */
export function isTextError({ codeName, message }: DbError): boolean {
	switch (codeName) {
		case "CANNOT_PARSE_INPUT_ASSERTION_FAILED":
			return !/^(Found garbage|Cannot parse (infinity|NaN))/.test(message);
		case "CANNOT_PARSE_DATETIME":
			return message.startsWith("Cannot read DateTime");
		case "CANNOT_READ_ALL_DATA":
			return /^(Unexpected (end of stream|EOF)|Cannot read all array|Input doesn't)/.test(message);
		case "CANNOT_PARSE_QUOTED_STRING":
			return message.startsWith("Cannot parse JSON string");
		case "CANNOT_READ_ARRAY_FROM_TEXT":
			return message.startsWith("Cannot read array");
		case "CANNOT_PARSE_IPV4":
		case "CANNOT_PARSE_IPV6":
			return !message.startsWith("Invalid");
		default:
			return textErrors.has(codeName);
	}
}

/** Gives errors in the text of data the name that they have when nobody knows their place. */
export function markTextError(error: unknown, place = ""): unknown {
	if (error instanceof DbError && error.place === undefined && isTextError(error)) error.place = place;
	return error;
}

/** An error that another library reports. Its text stays as it is, whatever happens on the way. */
export abstract class ForeignError extends DbError {
	override addMessage(_text: string): this {
		return this;
	}

	override copy(): this {
		return this;
	}

	abstract override display(): string;
}

/** An error of the network or of the operating system, which a server passes on as it is. */
export class SystemError extends ForeignError {
	readonly number: number;

	/** `number` is the one of the operating system, or 0. */
	constructor(number: number, message: string, options?: { cause?: unknown }) {
		super("POCO_EXCEPTION", message, options);
		this.number = number;
	}

	override display(): string {
		return `Poco::Exception. Code: 1000, e.code() = ${this.number}, ${this.message}`;
	}
}

/** A file that is not there. */
export class NoFileError extends DbError {
	constructor(path: string) {
		const reason = "errno: 2, strerror: No such file or directory";
		super("FILE_DOESNT_EXIST", `Cannot open file ${path}, ${reason}: , ${reason}`);
	}

	override display(): string {
		return super.display().replace("DB::Exception", "DB::ErrnoException");
	}
}

let nameByCode: Map<number, ErrorCodeName> | undefined;

/** The name of an error number, if there is one. */
export function errorCodeName(code: number): ErrorCodeName | undefined {
	if (!nameByCode) {
		nameByCode = new Map();
		for (const [name, value] of Object.entries(ErrorCodes)) if (!nameByCode.has(value)) nameByCode.set(value, name as ErrorCodeName);
	}
	return nameByCode.get(code);
}

/** Throws a {@link DbError}; usable where an expression is needed. */
export function fail(codeName: ErrorCodeName, message: string): never {
	throw new DbError(codeName, message);
}

/** Turns anything thrown into a {@link DbError}. */
export function toDbError(error: unknown): DbError {
	if (error instanceof DbError) return error;
	// Firefox has an error of its own for the stack.
	if (error instanceof Error && /call stack size exceeded|too much recursion/i.test(error.message)) {
		return new DbError("TOO_DEEP_RECURSION", "Stack size too large", { cause: error });
	}
	if (error instanceof RangeError && /array buffer allocation|array length: \d{9}/i.test(error.message)) {
		return new DbError("MEMORY_LIMIT_EXCEEDED", "Memory limit (total) exceeded: there is not enough memory for the query", {
			cause: error,
		});
	}
	const message = error instanceof Error ? error.message : String(error);
	return new DbError("STD_EXCEPTION", `std::exception. ${message}`, { cause: error });
}
