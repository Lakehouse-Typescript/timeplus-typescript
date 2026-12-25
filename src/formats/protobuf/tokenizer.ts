import { type ByteString, encodeUtf8 } from "../../common/bstr.ts";

/** Splits the text of `.proto` files into words. */

/** A place in a file; lines and columns count from 0. */
export interface Place {
	readonly line: number;
	readonly column: number;
}

/** Stands for the place of what no text was written for. */
export const nowhere: Place = { line: -1, column: 0 };

/** What is wrong in the text of a schema. */
export class SchemaProblem extends Error {
	readonly place: Place;

	constructor(place: Place, message: string) {
		super(message);
		this.place = place;
	}
}

export type TokenKind = "start" | "end" | "identifier" | "integer" | "float" | "string" | "symbol";

export interface Token extends Place {
	readonly kind: TokenKind;
	readonly text: ByteString;
	/** The column behind it. */
	readonly end: number;
}

const tabWidth = 8;

const isLetter = (char: string): boolean => (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || char === "_";
const isDigit = (char: string): boolean => char >= "0" && char <= "9";
const isOctal = (char: string): boolean => char >= "0" && char <= "7";
const isHex = (char: string): boolean => isDigit(char) || (char >= "a" && char <= "f") || (char >= "A" && char <= "F");
const isWordPart = (char: string): boolean => isLetter(char) || isDigit(char);
const isSpace = (char: string): boolean => char === " " || (char >= "\t" && char <= "\r");
/** The end of the text gives an empty string, so a zero can be told from it. */
const isInLine = (char: string): boolean => char !== "" && char !== "\n" && char !== "\0";
const isControl = (char: string): boolean => char !== "" && char < " " && !isSpace(char);

export class Tokenizer {
	current: Token = { kind: "start", text: "", line: 0, column: 0, end: 0 };
	previous: Token = this.current;
	readonly #text: ByteString;
	#position = 0;
	#char: string;
	#line = 0;
	#column = 0;

	constructor(text: ByteString) {
		this.#text = text;
		this.#char = text.charAt(0);
	}

	#fail(message: string, line: number = this.#line, column: number = this.#column): never {
		throw new SchemaProblem({ line, column }, message);
	}

	#step(): void {
		const char = this.#char;
		if (char === "\n") {
			this.#line++;
			this.#column = 0;
		} else if (char === "\t") this.#column += tabWidth - (this.#column % tabWidth);
		else this.#column++;
		this.#char = this.#text.charAt(++this.#position);
	}

	#take(char: string): boolean {
		if (this.#char !== char || char === "") return false;
		this.#step();
		return true;
	}

	#takeOne(isWanted: (char: string) => boolean): boolean {
		if (this.#char === "" || !isWanted(this.#char)) return false;
		this.#step();
		return true;
	}

	#takeAll(isWanted: (char: string) => boolean): void {
		while (this.#takeOne(isWanted));
	}

	/** Goes on to the next word. */
	next(): Token {
		this.previous = this.current;
		if (this.current.kind === "start" && this.#take("\xef") && !(this.#take("\xbb") && this.#take("\xbf"))) {
			this.#fail("Proto file starts with 0xEF but not UTF-8 BOM. Only UTF-8 is accepted for proto file.");
		}
		this.#skipSpace();
		const start = this.#position;
		const line = this.#line;
		const column = this.#column;
		const kind = this.#read(line, column);
		this.current = { kind, text: this.#text.slice(start, this.#position), line, column, end: this.#column };
		return this.current;
	}

	/** Goes over spaces and comments. */
	#skipSpace(): void {
		for (;;) {
			this.#takeAll(isSpace);
			if (this.#char !== "/") return;
			const next = this.#text.charAt(this.#position + 1);
			if (next === "/") this.#takeAll(isInLine);
			else if (next === "*") this.#skipBlock();
			else return;
		}
	}

	#skipBlock(): void {
		this.#step();
		this.#step();
		for (;;) {
			const char = this.#char;
			if (char === "" || char === "\0") this.#fail("End-of-file inside block comment.");
			this.#step();
			if (char === "*" && this.#take("/")) return;
			if (char === "/" && this.#char === "*") {
				this.#fail('"/*" inside block comment.  Block comments cannot be nested.');
			}
		}
	}

	#read(line: number, column: number): TokenKind {
		const char = this.#char;
		if (char === "") return "end";
		if (isControl(char)) this.#fail("Invalid control characters encountered in text.");
		if (this.#takeOne(isLetter)) {
			this.#takeAll(isWordPart);
			return "identifier";
		}
		if (this.#take("0")) return this.#number(true, false);
		if (this.#take(".")) {
			if (!this.#takeOne(isDigit)) return "symbol";
			const { previous } = this;
			if (previous.kind === "identifier" && previous.line === line && previous.end === column) {
				this.#fail("Need space between identifier and decimal point.", this.#line, this.#column - 2);
			}
			return this.#number(false, true);
		}
		if (this.#takeOne(isDigit)) return this.#number(false, false);
		if (char === '"' || char === "'") {
			this.#step();
			this.#string(char);
			return "string";
		}
		if (char >= "\x80") this.#fail(`Interpreting non ascii codepoint ${char.charCodeAt(0)}.`);
		this.#step();
		return "symbol";
	}

	#number(hasZero: boolean, hasPoint: boolean): TokenKind {
		let isFloat = hasPoint;
		if (hasZero && (this.#take("x") || this.#take("X"))) {
			if (!isHex(this.#char)) this.#fail('"0x" must be followed by hex digits.');
			this.#takeAll(isHex);
		} else if (hasZero && isDigit(this.#char)) {
			this.#takeAll(isOctal);
			if (isDigit(this.#char)) this.#fail("Numbers starting with leading zero must be in octal.");
		} else {
			this.#takeAll(isDigit);
			if (!hasPoint && this.#take(".")) {
				isFloat = true;
				this.#takeAll(isDigit);
			}
			if (this.#take("e") || this.#take("E")) {
				isFloat = true;
				if (!this.#take("-")) this.#take("+");
				if (!isDigit(this.#char)) this.#fail('"e" must be followed by exponent.');
				this.#takeAll(isDigit);
			}
		}
		if (isLetter(this.#char)) this.#fail("Need space between number and identifier.");
		if (this.#char === ".") {
			this.#fail(isFloat ? "Already saw decimal point or exponent; can't have another one." : "Hex and octal numbers must be integers.");
		}
		return isFloat ? "float" : "integer";
	}

	#string(quote: string): void {
		for (;;) {
			const char = this.#char;
			if (char === "" || char === "\0") this.#fail("Unexpected end of string.");
			if (char === "\n") this.#fail('Multiline strings are not allowed. Did you miss a "?.');
			this.#step();
			if (char === quote) return;
			if (char === "\\") this.#escape();
		}
	}

	#escape(): void {
		const char = this.#char;
		const hex = (count: number): boolean => {
			for (let i = 0; i < count; i++) if (!this.#takeOne(isHex)) return false;
			return true;
		};
		if (this.#takeOne((one) => "abfnrtv\\?\"'".includes(one) || isOctal(one))) return;
		if (char === "x" || char === "X") {
			this.#step();
			if (!hex(1)) this.#fail("Expected hex digits for escape sequence.");
		} else if (char === "u") {
			this.#step();
			if (!hex(4)) this.#fail("Expected four hex digits for \\u escape sequence.");
		} else if (char === "U") {
			this.#step();
			if (!(this.#take("0") && this.#take("0") && (this.#take("0") || this.#take("1")) && hex(5))) {
				this.#fail("Expected eight hex digits up to 10ffff for \\U escape sequence");
			}
		} else this.#fail("Invalid escape sequence in string literal.");
	}
}

/** The value of an integer token, or nothing if it is greater than `max`. */
export function parseInteger(text: string, max: bigint): bigint | undefined {
	const isOctal = /^0\d/.test(text);
	if (isOctal && /[89]/.test(text)) return undefined;
	const value = BigInt(isOctal ? `0o${text.slice(1)}` : text);
	return value > max ? undefined : value;
}

const escapes: Readonly<Record<string, string>> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/** The bytes that a string token stands for. */
export function parseString(token: ByteString): ByteString {
	const codes = /\\(?:([0-7]{1,3})|[xX]([\da-fA-F]{1,2})|(u[\da-fA-F]{4}(?:\\u[\da-fA-F]{4})*|U[\da-fA-F]{8})|([\s\S]))/g;
	return token.slice(1, -1).replace(codes, (_all, octal, hex, points, char) => {
		if (octal) return String.fromCharCode(Number.parseInt(octal, 8) & 255);
		if (hex) return String.fromCharCode(Number.parseInt(hex, 16));
		return points ? encodeUtf8(textOfPoints(points)) : (escapes[char] ?? char);
	});
}

/** Letters that stand there as `uXXXX\uXXXX`, where two can make one, or as `UXXXXXXXX`. */
const textOfPoints = (points: string): string =>
	points
		.split("\\")
		.map((point) => String.fromCodePoint(Number.parseInt(point.slice(1), 16)))
		.join("");
