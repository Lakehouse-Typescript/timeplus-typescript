/** Splits the text of a query into tokens. */

/** The order matters: everything before `EndOfStream` is a valid token, everything after it is an error. */
export const tokenNames = [
	"Whitespace",
	"Comment",
	"BareWord",
	"Number",
	"StringLiteral",
	"QuotedIdentifier",
	"OpeningRoundBracket",
	"ClosingRoundBracket",
	"OpeningSquareBracket",
	"ClosingSquareBracket",
	"OpeningCurlyBrace",
	"ClosingCurlyBrace",
	"Comma",
	"Semicolon",
	"VerticalDelimiter",
	"Dot",
	"Asterisk",
	"HereDoc",
	"DollarSign",
	"Plus",
	"Minus",
	"Slash",
	"Percent",
	"Arrow",
	"QuestionMark",
	"Colon",
	"Caret",
	"DoubleColon",
	"Equals",
	"NotEquals",
	"Less",
	"Greater",
	"LessOrEquals",
	"GreaterOrEquals",
	"Concatenation",
	"At",
	"DoubleAt",
	"EndOfStream",
	"Error",
	"ErrorMultilineCommentIsNotClosed",
	"ErrorSingleQuoteIsNotClosed",
	"ErrorDoubleQuoteIsNotClosed",
	"ErrorBackQuoteIsNotClosed",
	"ErrorSingleExclamationMark",
	"ErrorSinglePipeMark",
	"ErrorWrongNumber",
	"ErrorMaxQuerySizeExceeded",
] as const;

export type TokenName = (typeof tokenNames)[number];

/** Number of a kind of token by its name. */
export const Token = Object.fromEntries(tokenNames.map((name, index) => [name, index])) as Readonly<Record<TokenName, number>>;

const errorDescriptions: Partial<Record<TokenName, string>> = {
	Error: "Unrecognized token",
	ErrorMultilineCommentIsNotClosed: "Multiline comment is not closed",
	ErrorSingleQuoteIsNotClosed: "Single quoted string is not closed",
	ErrorDoubleQuoteIsNotClosed: "Double quoted string is not closed",
	ErrorBackQuoteIsNotClosed: "Back quoted string is not closed",
	ErrorSingleExclamationMark: "Exclamation mark can only occur in != operator",
	ErrorSinglePipeMark: "Pipe symbol could only occur in || operator",
	ErrorWrongNumber: "Wrong number",
	ErrorMaxQuerySizeExceeded: "Max query size exceeded",
};

export function describeErrorToken(type: number): string {
	return errorDescriptions[tokenNames[type]!] ?? "Not an error";
}

const SPACE = 1;
const DIGIT = 2;
const HEX_DIGIT = 4;
const WORD = 8;

/** What each byte can be part of. */
const classes = new Uint8Array(256);
for (const char of " \t\n\r\f\v") classes[char.charCodeAt(0)] = SPACE;
for (const char of "0123456789") classes[char.charCodeAt(0)] = DIGIT | HEX_DIGIT | WORD;
for (const char of "abcdefABCDEF") classes[char.charCodeAt(0)] = HEX_DIGIT | WORD;
for (const char of "ghijklmnopqrstuvwxyzGHIJKLMNOPQRSTUVWXYZ_") classes[char.charCodeAt(0)] = WORD;

export function isSpace(code: number): boolean {
	return (classes[code]! & SPACE) !== 0;
}

export function isWordCharacter(code: number): boolean {
	return (classes[code]! & WORD) !== 0;
}

/** Tokens of one character. */
const single = new Uint8Array(256);
for (const [char, type] of [
	["(", Token.OpeningRoundBracket],
	[")", Token.ClosingRoundBracket],
	["[", Token.OpeningSquareBracket],
	["]", Token.ClosingSquareBracket],
	["{", Token.OpeningCurlyBrace],
	["}", Token.ClosingCurlyBrace],
	[",", Token.Comma],
	[";", Token.Semicolon],
	["+", Token.Plus],
	["*", Token.Asterisk],
	["%", Token.Percent],
	["?", Token.QuestionMark],
	["^", Token.Caret],
] as const) {
	single[char.charCodeAt(0)] = type;
}

/** The end of white space that is written with characters outside of ASCII, as text processors do; `at` itself if there is none. */
function skipUnicodeSpace(text: string, at: number, end: number): number {
	for (;;) {
		const first = text.charCodeAt(at);
		if (at >= end) return at;
		if (isSpace(first)) {
			at++;
			continue;
		}
		const second = at + 1 < end ? text.charCodeAt(at + 1) : 0;
		if (first === 0xc2 && (second === 0x85 || second === 0xa0)) {
			at += 2;
			continue;
		}
		const third = at + 2 < end ? text.charCodeAt(at + 2) : 0;
		const isSpaceOfThreeBytes =
			(first === 0xe1 && second === 0xa0 && third === 0x8e) ||
			(first === 0xe2 && second === 0x80 && ((third >= 0x80 && third <= 0x8d) || third === 0xa8 || third === 0xa9 || third === 0xaf)) ||
			(first === 0xe2 && second === 0x81 && (third === 0x9f || third === 0xa0)) ||
			(first === 0xe3 && second === 0x80 && third === 0x80) ||
			(first === 0xef && second === 0xbb && third === 0xbf);
		if (!isSpaceOfThreeBytes) return at;
		at += 3;
	}
}

export class Lexer {
	readonly text: string;
	readonly #start: number;
	readonly #end: number;
	/** Where the longest allowed query ends. */
	readonly #limit: number;
	/** Start and end of the token that was read last. */
	begin: number;
	end: number;
	#previous: number = Token.Whitespace;

	constructor(text: string, start = 0, end = text.length, maxSize = 0) {
		this.text = text;
		this.#start = start;
		this.#end = end;
		this.#limit = maxSize > 0 ? start + maxSize : Number.POSITIVE_INFINITY;
		this.begin = start;
		this.end = start;
	}

	/** Reads the next token, {@link begin} and {@link end} tell where it is. */
	next(): number {
		this.begin = this.end;
		let type = this.#read();
		if (this.end > this.#limit) type = Token.ErrorMaxQuerySizeExceeded;
		if (type !== Token.Whitespace && type !== Token.Comment) this.#previous = type;
		return type;
	}

	#code(at: number): number {
		return at < this.#end ? this.text.charCodeAt(at) : -1;
	}

	#read(): number {
		const { text } = this;
		const end = this.#end;
		const begin = this.end;
		if (begin >= end) return Token.EndOfStream;
		const code = text.charCodeAt(begin);
		const kind = classes[code]!;
		if (kind & SPACE) {
			let at = begin + 1;
			while (at < end && classes[text.charCodeAt(at)]! & SPACE) at++;
			this.end = at;
			return Token.Whitespace;
		}
		if (kind & DIGIT) return this.#number(begin);
		if (kind & WORD) return this.#word(begin);
		this.end = begin + 1;
		if (single[code]) return single[code]!;
		const next = this.#code(begin + 1);
		switch (code) {
			case 0x27: // '
				return this.#quoted(code, Token.StringLiteral, Token.ErrorSingleQuoteIsNotClosed);
			case 0x22: // "
				return this.#quoted(code, Token.QuotedIdentifier, Token.ErrorDoubleQuoteIsNotClosed);
			case 0x60: // `
				return this.#quoted(code, Token.QuotedIdentifier, Token.ErrorBackQuoteIsNotClosed);
			case 0x2e: // .
				return this.#dot(begin);
			case 0x2d: // -
				if (next === 0x3e) return this.#long(Token.Arrow);
				return next === 0x2d ? this.#lineComment() : Token.Minus;
			case 0x2f: // /
				if (next === 0x2f) return this.#lineComment();
				return next === 0x2a ? this.#comment() : Token.Slash;
			case 0x3d: // =
				return next === 0x3d ? this.#long(Token.Equals) : Token.Equals;
			case 0x21: // !
				return next === 0x3d ? this.#long(Token.NotEquals) : Token.ErrorSingleExclamationMark;
			case 0x3c: // <
				if (next === 0x3d) return this.#long(Token.LessOrEquals);
				return next === 0x3e ? this.#long(Token.NotEquals) : Token.Less;
			case 0x3e: // >
				return next === 0x3d ? this.#long(Token.GreaterOrEquals) : Token.Greater;
			case 0x3a: // :
				return next === 0x3a ? this.#long(Token.DoubleColon) : Token.Colon;
			case 0x7c: // |
				return next === 0x7c ? this.#long(Token.Concatenation) : Token.ErrorSinglePipeMark;
			case 0x40: // @
				return next === 0x40 ? this.#long(Token.DoubleAt) : Token.At;
			case 0x5c: // \
				return next === 0x47 ? this.#long(Token.VerticalDelimiter) : Token.Error;
			case 0x24: // $
				return this.#dollar(begin);
		}
		const after = skipUnicodeSpace(text, begin, end);
		if (after === begin) return Token.Error;
		this.end = after;
		return Token.Whitespace;
	}

	/** A token of two characters. */
	#long(type: number): number {
		this.end++;
		return type;
	}

	#word(at: number): number {
		const { text } = this;
		const end = this.#end;
		at++;
		for (; at < end; at++) {
			const code = text.charCodeAt(at);
			if (!(classes[code]! & WORD) && code !== 0x24) break;
		}
		this.end = at;
		return Token.BareWord;
	}

	#quoted(quote: number, success: number, error: number): number {
		const { text } = this;
		const end = this.#end;
		let at = this.end;
		for (;;) {
			let code = 0;
			while (at < end) {
				code = text.charCodeAt(at);
				if (code === quote || code === 0x5c) break;
				at++;
			}
			if (at >= end) break;
			if (code === quote) {
				at++;
				if (at >= end || text.charCodeAt(at) !== quote) {
					this.end = at;
					return success;
				}
			} else if (++at >= end) break;
			at++;
		}
		this.end = end;
		return error;
	}

	#lineComment(): number {
		const at = this.text.indexOf("\n", this.begin);
		this.end = at < 0 || at > this.#end ? this.#end : at;
		return Token.Comment;
	}

	/** Comments in slashes and stars can be nested. */
	#comment(): number {
		const { text } = this;
		const end = this.#end;
		let level = 1;
		let at = this.begin + 2;
		while (at + 2 <= end) {
			const code = text.charCodeAt(at);
			const next = text.charCodeAt(at + 1);
			if (code === 0x2f && next === 0x2a) {
				at += 2;
				level++;
			} else if (code === 0x2a && next === 0x2f) {
				at += 2;
				if (--level === 0) {
					this.end = at;
					return Token.Comment;
				}
			} else at++;
		}
		this.end = end;
		return Token.ErrorMultilineCommentIsNotClosed;
	}

	/** `$name$ … $name$`, a lone `$` or a word. */
	#dollar(begin: number): number {
		const { text } = this;
		const end = this.#end;
		const nameEnd = text.indexOf("$", begin + 1);
		if (nameEnd >= 0 && nameEnd < end) {
			const mark = text.slice(begin, nameEnd + 1);
			const close = text.indexOf(mark, nameEnd + 1);
			if (close >= 0 && close + mark.length <= end) {
				this.end = close + mark.length;
				return Token.HereDoc;
			}
		}
		if (begin + 1 === end || !isWordCharacter(text.charCodeAt(begin + 1))) return Token.DollarSign;
		return this.#word(begin);
	}

	#dot(begin: number): number {
		const previous = this.#previous;
		const isOperator =
			begin > this.#start &&
			(!(this.#code(begin + 1) >= 0x30 && this.#code(begin + 1) <= 0x39) ||
				previous === Token.ClosingRoundBracket ||
				previous === Token.ClosingSquareBracket ||
				previous === Token.BareWord ||
				previous === Token.QuotedIdentifier ||
				previous === Token.Number);
		if (isOperator) return Token.Dot;
		this.end = this.#exponent(this.#digits(begin + 1, DIGIT, true), false);
		return Token.Number;
	}

	/** Skips digits, which may have single underscores between them. */
	#digits(at: number, kind: number, startOfBlock: boolean): number {
		const { text } = this;
		const end = this.#end;
		for (; at < end; at++) {
			const code = text.charCodeAt(at);
			if (!(classes[code]! & kind)) {
				if (code !== 0x5f || startOfBlock || at + 1 === end) break;
				const next = text[at + 1]!;
				if ("_pP;.".includes(next) || (kind !== HEX_DIGIT && (next === "e" || next === "E"))) break;
			}
			startOfBlock = false;
		}
		return at;
	}

	/** Skips `e+10` or, for hex numbers, `p-3`. */
	#exponent(at: number, hex: boolean): number {
		const code = this.#code(at) | 0x20;
		if (at + 1 >= this.#end || code !== (hex ? 0x70 : 0x65)) return at;
		at++;
		const sign = this.#code(at);
		if (at + 1 < this.#end && (sign === 0x2d || sign === 0x2b)) at++;
		return this.#digits(at, DIGIT, true);
	}

	#number(begin: number): number {
		const { text } = this;
		const end = this.#end;
		let at = begin;
		if (this.#previous === Token.Dot) {
			// A digit after a dot is the number of an element, as in `x.1.1`.
			at = this.#digits(at + 1, DIGIT, false);
		} else {
			let kind = DIGIT;
			const mark = this.#code(begin + 1) | 0x20;
			if (begin + 2 < end && text.charCodeAt(begin) === 0x30 && (mark === 0x78 || mark === 0x62) && text[begin + 2] !== ";") {
				if (mark === 0x78) kind = HEX_DIGIT;
				at = this.#digits(at + 2, kind, true);
			} else at = this.#digits(at + 1, kind, false);
			if (this.#code(at) === 0x2e) at = this.#digits(at + 1, kind, true);
			at = this.#exponent(at, kind === HEX_DIGIT);
		}
		if (at < end && isWordCharacter(text.charCodeAt(at))) {
			// A name that starts with digits.
			do at++;
			while (at < end && isWordCharacter(text.charCodeAt(at)));
			this.end = at;
			for (let i = begin; i < at; i++) {
				const code = text.charCodeAt(i);
				if (!isWordCharacter(code) && code !== 0x24) return Token.ErrorWrongNumber;
			}
			return Token.BareWord;
		}
		this.end = at;
		return Token.Number;
	}
}

/** Puts a query in one line: every run of white space becomes one space, comments stay as they are. */
export function toOneLineQuery(query: string): string {
	const lexer = new Lexer(query);
	let line = "";
	for (let type = lexer.next(); type !== Token.EndOfStream; type = lexer.next()) {
		if (type === Token.Whitespace) line += " ";
		else {
			line += query.slice(lexer.begin, lexer.end);
			if (type === Token.Comment && query[lexer.end] === "\n") line += "\n";
		}
	}
	return line;
}
