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

/** A syntax error for people who read: the whole query with the wrong place marked, and what could stand there. */
export function describeSyntaxError(message: string, query: string): string {
	const found =
		/^(Syntax error.*?: failed at position (\d+)(?: \([\s\S]*?'\))?(?: \(line \d+, col \d+\))?): [\s\S]*?\. (Expected one of: [\s\S]*)$/.exec(
			message,
		);
	if (!found) return message;
	const [, start, position, expected] = found;
	const at = Number(position) - 1;
	const isInside = at < query.length;
	const marked = isInside ? `${query.slice(0, at)}\x1b[41;1m${query[at]}\x1b[0m${query.slice(at + 1)}` : `${query}\x1b[41;1m \x1b[0m`;
	return `${start}:\n\n${marked}\n\n${expected}`;
}
