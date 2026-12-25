import { DbError, errorCodeName } from "../common/errors.ts";

/** Errors that a client shows, with the names of classes that Proton has for them. */

/** An error that came from the other side. */
export interface RemoteError {
	readonly code: number;
	/** As it is shown, with the class in front. */
	readonly text: string;
}

/** `Code: 62. DB::Exception: … (SYNTAX_ERROR)` */
export function errorDisplay({ code, text }: RemoteError): string {
	return `Code: ${code}. ${text}${text.endsWith(".") ? "" : "."} (${errorCodeName(code) ?? ""})`;
}

/** An error that the other side has sent, thrown here. */
export class RemoteFailure extends DbError {
	readonly #text: string;

	constructor({ code, text }: RemoteError) {
		super(code, text.replace(/^DB::\w+: /, ""));
		this.#text = text;
	}

	override display(): string {
		return errorDisplay({ code: this.code, text: this.#text });
	}
}

/** Something wrong with the connection itself. */
export class NetError extends DbError {
	override display(): string {
		return super.display().replace("DB::Exception", "DB::NetException");
	}
}

const reasons: Readonly<Record<string, string>> = {
	EACCES: "Permission denied",
	EEXIST: "File exists",
	EISDIR: "Is a directory",
	ENOENT: "No such file or directory",
	ENOSPC: "No space left on device",
	EPIPE: "Broken pipe",
};

/** An error of the operating system: `doing what, errno: 2, strerror: No such file or directory`. */
export class SystemFailure extends DbError {
	constructor(name: ConstructorParameters<typeof DbError>[0], text: string, { errno = 0, code = "" }: NodeJS.ErrnoException) {
		const reason = `, errno: ${Math.abs(errno)}, strerror: ${reasons[code] ?? code}`;
		super(name, `${text}${reason}: ${reason}`);
	}

	override display(): string {
		return super.display().replace("DB::Exception", "DB::ErrnoException");
	}
}

/** How much of a query a message shows from the wrong place on. */
const SHOWN_CHARACTERS = 160;

/** A syntax error for people who read: the whole query with the wrong place marked, and what could stand there. */
export function describeSyntaxError(message: string, query: string): string {
	const position = /^Syntax error.*?: failed at position (\d+)/.exec(message)?.[1];
	if (position === undefined) return message;
	const at = Number(position) - 1;
	const excerpt = `: ${query.slice(at, at + SHOWN_CHARACTERS)}. `;
	const place = message.indexOf(excerpt);
	if (place < 0) return message;
	const wrong = /^(?:[\xc0-\xff][\x80-\xbf]*|[\s\S])/.exec(query.slice(at))?.[0] ?? "";
	const marked = `${query.slice(0, at)}\x1b[41;1m${wrong || " "}\x1b[0m${query.slice(at + wrong.length)}`;
	return `${message.slice(0, place)}:\n\n${marked}\n\n${message.slice(place + excerpt.length)}`;
}
