import { encodeUtf8 } from "../common/bstr.ts";
import { Lexer, Token } from "../parser/lexer.ts";

/** Colours of queries while they are written. A style is the number of a colour or of a kind of text for the terminal. */

const PLAIN = "";
const BOLD = "1";
const GRAY = "1;30";
const RED = "31";
const GREEN = "32";
const BROWN = "33";
const MAGENTA = "35";
const CYAN = "36";

const styles = new Map<number, string>([
	[Token.Whitespace, PLAIN],
	[Token.BareWord, PLAIN],
	[Token.Comment, GRAY],
	[Token.Number, GREEN],
	[Token.StringLiteral, CYAN],
	[Token.HereDoc, CYAN],
	[Token.QuotedIdentifier, MAGENTA],
	[Token.DoubleAt, MAGENTA],
	...(["OpeningRoundBracket", "ClosingRoundBracket", "OpeningSquareBracket", "ClosingSquareBracket", "DoubleColon"] as const).map(
		(name) => [Token[name], BROWN] as const,
	),
	...(["OpeningCurlyBrace", "ClosingCurlyBrace", "Comma", "Semicolon", "VerticalDelimiter", "Dot", "Asterisk", "Plus"] as const).map(
		(name) => [Token[name], BOLD] as const,
	),
	...(["Minus", "Slash", "Percent", "Arrow", "QuestionMark", "Colon", "Equals", "NotEquals", "Less", "Greater"] as const).map(
		(name) => [Token[name], BOLD] as const,
	),
	...(["LessOrEquals", "GreaterOrEquals", "Concatenation", "At"] as const).map((name) => [Token[name], BOLD] as const),
]);

/** Characters that a byte string of UTF-8 stands for. */
function countCharacters(text: string, from: number, to: number): number {
	let count = 0;
	for (let i = from; i < to; i++) if ((text.charCodeAt(i) & 0xc0) !== 0x80) count++;
	return count;
}

/** The style of each character of a query. In long numbers the digit before each group of three is underlined. */
export function highlight(characters: readonly string[]): string[] {
	const text = encodeUtf8(characters.join(""));
	const found: string[] = [];
	const lexer = new Lexer(text);
	for (let type = lexer.next(); type !== Token.EndOfStream; type = lexer.next()) {
		const start = found.length;
		const style = styles.get(type) ?? RED;
		for (let left = countCharacters(text, lexer.begin, lexer.end); left > 0; left--) found.push(style);
		if (type !== Token.Number) continue;
		const digits = /^(\d{5,})(\.\d*)?$/.exec(text.slice(lexer.begin, lexer.end))?.[1]?.length ?? 0;
		for (let at = digits - 4; at >= 0; at -= 3) found[start + at] = `${style};4`;
	}
	return found;
}

/** True if the last thing in a query says that it ends here. */
export function isFinished(text: string): boolean {
	const lexer = new Lexer(encodeUtf8(text));
	let last: number = Token.Whitespace;
	for (let type = lexer.next(); type !== Token.EndOfStream; type = lexer.next()) if (type !== Token.Whitespace) last = type;
	return last === Token.Semicolon || last === Token.VerticalDelimiter;
}
