import { decodeUtf8, encodeUtf8 } from "../../common/bstr.ts";
import { ConnectionError } from "../host.ts";

/** An error that the server has sent, or that there is no connection. The message is what `psql` would show. */
export class PostgresError extends Error {
	/** Five characters of the SQL standard, or empty if the error is not from the server. */
	readonly state: string;

	constructor(state: string, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "PostgresError";
		this.state = state;
	}

	/** Another connection may do better. */
	get isLost(): boolean {
		return this.state === "" || this.state.startsWith("08") || this.state.startsWith("57P");
	}
}

const widest = 60;
const leastRight = 10;

/** The line of the query where the error is, cut to a length that can be read, and a mark below it. */
function excerpt(query: string, position: number): string {
	const text = [...decodeUtf8(query)];
	const place = Math.min(position - 1, text.length);
	const line = text.slice(0, place).filter((char) => char === "\n").length + 1;
	let start = text.lastIndexOf("\n", place - 1) + 1;
	let end = text.indexOf("\n", place);
	if (end < 0) end = text.length;
	let [before, after] = ["", ""];
	if (end - start > widest) {
		if (start + widest >= place + leastRight) {
			end = start + widest;
			after = "...";
		} else {
			if (place + leastRight < end) {
				end = place + leastRight;
				after = "...";
			}
			start = Math.max(start, end - widest);
			before = "...";
		}
	}
	const head = `LINE ${line}: ${before}`;
	const shown = text.slice(start, end).join("").replaceAll("\t", " ");
	return encodeUtf8(`${head}${shown}${after}\n${" ".repeat(head.length + place - start)}^\n`);
}

const details = [
	["D", "DETAIL"],
	["H", "HINT"],
	["W", "CONTEXT"],
] as const;

export function errorFrom(fields: ReadonlyMap<string, string>, query?: string): PostgresError {
	const position = Number(fields.get("P") ?? 0);
	let message = `${fields.get("S") ?? "ERROR"}:  ${fields.get("M") ?? ""}\n`;
	if (query !== undefined && position > 0) message += excerpt(query, position);
	for (const [letter, label] of details) if (fields.has(letter)) message += `${label}:  ${fields.get(letter)}\n`;
	return new PostgresError(fields.get("C") ?? "", message);
}

export function lostConnection(cause?: unknown): PostgresError {
	const reason =
		"server closed the connection unexpectedly\n\tThis probably means the server terminated abnormally\n\tbefore or while processing the request.\n";
	return new PostgresError("", reason, { cause });
}

/** Why no connection could be opened, in the words of the client library of PostgreSQL. */
export function connectError(cause: unknown, host: string, port: number): PostgresError {
	const reason = cause instanceof ConnectionError ? cause.reason : "other";
	if (reason === "unknown host") {
		return new PostgresError("", `could not translate host name "${host}" to address: Name or service not known\n`, { cause });
	}
	const reasons: Partial<Record<typeof reason, string>> = {
		refused: "Connection refused\n\tIs the server running on that host and accepting TCP/IP connections?\n",
		timeout: "timeout expired\n",
		unreachable: "No route to host\n\tIs the server running on that host and accepting TCP/IP connections?\n",
		closed: lostConnection().message,
		reset: lostConnection().message,
	};
	return failedConnection(host, port, reasons[reason] ?? `${(cause as Error).message}\n`, cause);
}

export function failedConnection(host: string, port: number, reason: string, cause?: unknown): PostgresError {
	const state = cause instanceof PostgresError ? cause.state : "";
	return new PostgresError(state, `connection to server at "${host}", port ${port} failed: ${reason}`, { cause });
}
