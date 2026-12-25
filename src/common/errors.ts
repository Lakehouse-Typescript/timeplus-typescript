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

	/** The text clients print: `Code: 62. DB::Exception: … (SYNTAX_ERROR)`. */
	display(): string {
		const kind = this.place === undefined ? "Exception" : "ParsingException";
		const text = this.message + (this.place ?? "");
		return `Code: ${this.code}. DB::${kind}: ${text}${/[.!?]$/.test(text) ? "" : "."} (${this.codeName})`;
	}
}

/** An error of the network or of the operating system, which a server passes on as it is. */
export class SystemError extends DbError {
	readonly number: number;

	/** `number` is the one of the operating system, or 0. */
	constructor(number: number, message: string, options?: { cause?: unknown }) {
		super("POCO_EXCEPTION", message, options);
		this.number = number;
	}

	override addMessage(_text: string): this {
		return this;
	}

	override display(): string {
		return `Poco::Exception. Code: 1000, e.code() = ${this.number}, ${this.message}`;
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
	if (error instanceof RangeError && /call stack/i.test(error.message)) {
		return new DbError("TOO_DEEP_RECURSION", "Stack size too large", { cause: error });
	}
	const message = error instanceof Error ? error.message : String(error);
	return new DbError("STD_EXCEPTION", `std::exception. ${message}`, { cause: error });
}
