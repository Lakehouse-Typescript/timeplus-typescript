import { stringToBytes } from "../common/bstr.ts";
import { sipHash64 } from "../common/hash/sip.ts";
import { Lexer, Token } from "./lexer.ts";

/** Makes queries that only differ in their literals the same. */

/** Whether a token is a name, not of a function. */
const isName = (type: number, query: string, end: number): boolean =>
	type === Token.QuotedIdentifier || (type === Token.BareWord && query[end] !== "(");

const isLiteral = (type: number): boolean => type === Token.Number || type === Token.StringLiteral || type === Token.HereDoc;

/** Whether a name looks made by a program: with white space, more than two digits, or as long as a UUID. */
const isGenerated = (name: string): boolean => name.length >= 36 || /[ \t\n\r\f\v]|\d\D*\d\D*\d/.test(name);

/**
 * Replaces literals with `?`, lists of literals with `?..` and generated names with `` `?` ``.
 * White space and comments become one space.
 */
export function normalizeQuery(query: string, keepNames = false): string {
	const lexer = new Lexer(query);
	let result = "";
	let literals = 0;
	let afterSpace = false;
	let commaIsDue = false;
	let spaceIsDue = false;
	for (;;) {
		const type = lexer.next();
		if (type === Token.Whitespace || type === Token.Comment) {
			if (!afterSpace) {
				if (literals > 0) spaceIsDue = true;
				else if (lexer.begin > 0) result += " ";
			}
			afterSpace = true;
			continue;
		}
		afterSpace = false;
		if (isLiteral(type)) {
			if (literals++ === 0) result += "?";
			spaceIsDue = false;
			commaIsDue = false;
			continue;
		}
		if (type === Token.Comma) {
			if (literals > 0) {
				commaIsDue = true;
				continue;
			}
		} else if (commaIsDue && (type === Token.Plus || type === Token.Minus)) {
			continue;
		} else {
			result += `${literals > 1 ? ".." : ""}${commaIsDue ? "," : ""}${spaceIsDue ? " " : ""}`;
			literals = 0;
			commaIsDue = false;
			spaceIsDue = false;
		}
		if (type >= Token.EndOfStream) return result;
		const text = query.slice(lexer.begin, lexer.end);
		result += !keepNames && isName(type, query, lexer.end) && isGenerated(text) ? "`?`" : text;
	}
}

/** Hash of a query that is the same for queries which only differ in literals and generated names. */
export function normalizedQueryHash(query: string, keepNames = false): bigint {
	const lexer = new Lexer(query);
	let hashed = "";
	let literals = 0;
	let commaIsDue = false;
	for (;;) {
		const type = lexer.next();
		if (type === Token.Whitespace || type === Token.Comment) continue;
		if (isLiteral(type)) {
			if (literals++ === 0) hashed += "\0";
			commaIsDue = false;
			continue;
		}
		if (type === Token.Comma) {
			if (literals > 0) {
				commaIsDue = true;
				continue;
			}
		} else {
			hashed += `${literals > 1 ? "\0" : ""}${commaIsDue ? "," : ""}`;
			literals = 0;
			commaIsDue = false;
		}
		if (type >= Token.EndOfStream) return sipHash64(stringToBytes(hashed));
		const text = query.slice(lexer.begin, lexer.end);
		hashed += !keepNames && isName(type, query, lexer.end) && isGenerated(text) ? "\x01" : text;
	}
}
