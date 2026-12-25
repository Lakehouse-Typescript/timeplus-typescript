import { ErrorCodes } from "../common/error-codes.ts";
import { DbError } from "../common/errors.ts";

/** What stands around the queries of a script: comments with hints for tests, tags, semicolons. All texts are byte strings. */

const token =
	/\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?(?:\*\/|$)|#[ !][^\n]*(?:\n|$)|'(?:[^'\\]|\\[\s\S]|'')*'|"(?:[^"\\]|\\[\s\S]|"")*"|`(?:[^`\\]|\\[\s\S]|``)*`|\$(\w*)\$[\s\S]*?\$\1\$|[^\s'"`/#;$-]+|[\s\S]/y;

const isComment = (text: string): boolean => text.startsWith("--") || text.startsWith("/*") || /^#[ !]/.test(text);
const isSpace = (text: string): boolean => /^\s/.test(text);

function* tokensOf(text: string, start: number): Generator<{ text: string; end: number }, void> {
	token.lastIndex = start;
	for (let found = token.exec(text); found; found = token.exec(text)) {
		const end = token.lastIndex;
		yield { text: found[0], end };
		token.lastIndex = end;
	}
}

/** The place behind spaces and comments. */
export function skipBlank(text: string, start: number): number {
	let at = start;
	for (const { text: part, end } of tokensOf(text, start)) {
		if (!isSpace(part) && !isComment(part)) break;
		at = end;
	}
	return at;
}

export const skipSpaces = (text: string, start: number): number => {
	let at = start;
	while (at < text.length && isSpace(text[at]!)) at++;
	return at;
};

export function lineEnd(text: string, start: number): number {
	const end = text.indexOf("\n", start);
	return end < 0 ? text.length : end;
}

/** Takes the semicolons behind a query along, and the comment on the same line, since hints stand there. */
export function endWithComment(text: string, start: number): number {
	let end = start;
	let next = skipBlank(text, end);
	while (text[next] === ";") {
		end = next + 1;
		next = skipBlank(text, end);
	}
	const newline = lineEnd(text, end);
	return newline <= next ? newline : end;
}

/** The place behind the next semicolon that stands on its own. */
export function skipQuery(text: string, start: number): number {
	for (const { text: part, end } of tokensOf(text, start)) if (part.startsWith(";")) return end - part.length + 1;
	return text.length;
}

/** Length of the lines with tags at the start of a test. */
export function tagsLength(text: string): number {
	const line = /[ \t]*--([^\r\n]*)(\r\n|\n\r|\r|\n|$)/y;
	let end = 0;
	for (let found = line.exec(text); found && end < text.length; found = line.exec(text)) {
		if (end === 0 && !/^[ \t]*Tags:/.test(found[1]!)) return 0;
		end = line.lastIndex;
	}
	return end;
}

function codeOf(word: string): number {
	if (/^[+-]?\d/.test(word)) return Number.parseInt(word, 10);
	const code = (ErrorCodes as Readonly<Record<string, number>>)[word];
	if (code === undefined) throw new DbError("NO_SUCH_ERROR_CODE", `No error code with name: '${word}'`);
	return code;
}

/** What the comments of a query say: `-- { serverError 43 }`, `-- { echoOn }`. */
export interface Hints {
	/** 0 if no error is expected. */
	serverError: number;
	clientError: number;
	echo: boolean | undefined;
}

export function readHints(text: string): Hints {
	const hints: Hints = { serverError: 0, clientError: 0, echo: undefined };
	let isLeading = true;
	for (const { text: part } of tokensOf(text, 0)) {
		if (isSpace(part)) continue;
		if (!isComment(part)) {
			isLeading = false;
			continue;
		}
		const words = /\{([^}]*)\}/.exec(part)?.[1]?.trim().split(/\s+/) ?? [];
		for (const [i, word] of words.entries()) {
			if (word === "serverError" && !isLeading) hints.serverError = codeOf(words[i + 1] ?? "");
			else if (word === "clientError" && !isLeading) hints.clientError = codeOf(words[i + 1] ?? "");
			else if (word === "echo" || word === "echoOn") hints.echo = true;
			else if (word === "echoOff") hints.echo = false;
		}
	}
	return hints;
}
