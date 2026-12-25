import { DbError } from "../common/errors.ts";
import type { LiteralValue } from "./ast.ts";
import { describeErrorToken, Token } from "./lexer.ts";
import type { Parser } from "./parser.ts";

/** The texts of syntax errors. */

const SHOWN_CHARACTERS = 160;

interface TokenPlace {
	type: number;
	begin: number;
	end: number;
}

/** What went wrong and where, in the terms of one query out of a longer text. */
interface ErrorPlace {
	sql: string;
	/** Where the query starts. */
	start: number;
	/** What the query is, for example `END OF QUERY`; can be empty. */
	description: string;
}

function commonMessage({ sql, start, description }: ErrorPlace, token: TokenPlace): string {
	const isEnd = token.type === Token.EndOfStream || token.type === Token.Semicolon;
	let message = `Syntax error${description === "" ? "" : ` (${description})`}: failed at position ${token.begin - start + 1}`;
	message += isEnd ? " (end of query)" : ` ('${sql.slice(token.begin, token.end)}')`;
	const newline = sql.indexOf("\n", start);
	if (newline >= 0 && newline + 1 < sql.length) {
		const before = sql.slice(start, token.begin).split("\n");
		message += ` (line ${before.length}, col ${before.at(-1)!.length + 1})`;
	}
	return `${message}: ${sql.slice(token.begin, token.begin + SHOWN_CHARACTERS)}. `;
}

export function syntaxErrorMessage(place: ErrorPlace, token: TokenPlace, expected: readonly string[]): string {
	const message = commonMessage(place, token);
	if (expected.length === 0) return message;
	return `${message}Expected ${expected.length > 1 ? "one of: " : ""}${expected.join(", ")}`;
}

export function lexicalErrorMessage(place: ErrorPlace, token: TokenPlace): string {
	const text = place.sql.slice(token.begin, token.end);
	return commonMessage(place, token) + describeErrorToken(token.type) + (text === "" ? "" : `: '${text}'`);
}

/** The brackets that have no partner, up to the first that cannot be matched. */
function unmatchedBrackets(parser: Parser): TokenPlace[] {
	const open: TokenPlace[] = [];
	/** The bracket of `session(…)`, in which a range such as `[a, b)` can stand. */
	let session: TokenPlace | undefined;
	let previous: TokenPlace | undefined;
	for (let i = 0; ; i++) {
		const token = parser.tokenAt(i);
		if (token.type >= Token.EndOfStream) return open;
		if (token.type === Token.OpeningRoundBracket || token.type === Token.OpeningSquareBracket) {
			open.push(token);
			const isCall = token.type === Token.OpeningRoundBracket && previous !== undefined;
			if (isCall && parser.sql.slice(previous!.begin, previous!.end) === "session") session = token;
		} else if (token.type === Token.ClosingRoundBracket || token.type === Token.ClosingSquareBracket) {
			const last = open.at(-1);
			const isRange = session !== undefined && open.length >= 2 && open.at(-2)!.begin === session.begin;
			if (last?.type === token.type - 1 || (last && isRange)) open.pop();
			else {
				open.push(token);
				return open;
			}
		}
		previous = token;
	}
}

/** The message for brackets without a partner, `undefined` if all brackets match. */
export function unmatchedBracketsMessage(place: ErrorPlace, parser: Parser): string | undefined {
	const brackets = unmatchedBrackets(parser);
	if (brackets.length === 0) return undefined;
	return `${commonMessage(place, brackets[0]!)}Unmatched parentheses: ${brackets.map((token) => place.sql[token.begin]).join("")}`;
}

export function syntaxError(message: string): DbError {
	return new DbError("SYNTAX_ERROR", message);
}

/** A literal of another type stands where the text of a query needs a certain one. */
export function badGet({ type }: LiteralValue, needed: "String" | "UInt64"): DbError {
	return new DbError("BAD_GET", `Bad get: has ${type === "null" ? "Null" : type}, requested ${needed}`);
}
