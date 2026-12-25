import { DbError } from "../../common/errors.ts";

/** What went wrong while reading or writing a file, in the words of the Arrow library: a kind and a text. */
export class ArrowError extends Error {
	/** The kind and the text, as Proton shows them. */
	readonly status: string;

	constructor(
		kind: "Invalid" | "IOError" | "NotImplemented" | "Type error" | "Key error" | "Unknown error" | "Out of memory",
		text: string,
	) {
		super(text);
		this.status = `${kind}: ${text}`;
	}
}

export const invalid = (text: string): ArrowError => new ArrowError("Invalid", text);
/** What Parquet complains about while reading pages. */
export const parquetError = (text: string): ArrowError => new ArrowError("IOError", text);
export const endOfStream = (reason = ""): ArrowError => parquetError(`Unexpected end of stream${reason && `: ${reason}`}`);

/** An error of reading, which the server calls a `ParsingException`. */
export const unreadable = (text: string): DbError => Object.assign(new DbError("CANNOT_READ_ALL_DATA", text), { place: "" });

/** Runs a step whose errors Proton passes on with a code of its own. */
export function withStatus<T>(run: () => T, fail: (status: string) => DbError): T {
	try {
		return run();
	} catch (error) {
		if (error instanceof ArrowError) throw fail(error.status);
		throw error;
	}
}

/** An exception of a library that Proton does not know. Nothing is ever added to its text. */
class LibraryError extends DbError {
	constructor(type: string, text: string) {
		super("STD_EXCEPTION", `std::exception. Code: 1001, type: ${type}, e.what() = ${text}`);
	}

	override addMessage(_text: string): this {
		return this;
	}

	override display(): string {
		return this.message;
	}
}

export const libraryError = (type: string, text: string): DbError => new LibraryError(type, text);
