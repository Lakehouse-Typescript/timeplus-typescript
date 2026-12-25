import { DbError } from "../common/errors.ts";
import type { Literal, LiteralValue } from "./ast.ts";
import { Token, tokenNames } from "./lexer.ts";
import { describe, keyword, type Parser, type Rule, rule } from "./parser.ts";

/** Constants: numbers, strings, and arrays, tuples and maps of constants. */

export function literal(value: LiteralValue): Literal {
	return { kind: "literal", value };
}

export function stringLiteral(value: string): Literal {
	return { kind: "literal", value: { type: "string", value } };
}

const escapes: Readonly<Record<string, string>> = {
	a: "\x07",
	b: "\b",
	e: "\x1b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\v",
	"0": "\0",
};

function hexDigit(char: string): number {
	const value = Number.parseInt(char, 16);
	return Number.isNaN(value) ? 0xff : value;
}

/** Text of something in quotes: a quote is doubled or has a backslash in front of it. Throws if an escape is cut off. */
export function unquote(text: string): string {
	const quote = text[0]!;
	const inner = text.slice(1, -1);
	if (!inner.includes("\\")) return inner.includes(quote) ? inner.replaceAll(quote + quote, quote) : inner;
	let value = "";
	let at = 1;
	for (;;) {
		let end = at;
		while (end < text.length && text[end] !== quote && text[end] !== "\\") end++;
		value += text.slice(at, end);
		if (end >= text.length) {
			throw new DbError("CANNOT_PARSE_QUOTED_STRING", "Cannot parse quoted string: expected closing quote");
		}
		if (text[end] === quote) {
			if (text[end + 1] !== quote) return value;
			value += quote;
			at = end + 2;
			continue;
		}
		const char = text[end + 1];
		at = end + 2;
		if (char === undefined || (char === "x" && at + 2 > text.length)) {
			throw new DbError("CANNOT_PARSE_ESCAPE_SEQUENCE", "Cannot parse escape sequence");
		}
		if (char === "x") {
			value += String.fromCharCode((hexDigit(text[at]!) * 16 + hexDigit(text[at + 1]!)) & 0xff);
			at += 2;
		} else if (char in escapes) value += escapes[char];
		else if ("\\'\"`/=".includes(char) || char < " ") value += char;
		// Other escapes keep the backslash, which helps with patterns such as '100\%'.
		else if (char !== "N") value += `\\${char}`;
	}
}

/** Value of `0x1.8p3`, which JavaScript has no notation for. */
function parseHexFloat(text: string): number {
	const parts = /^0[xX]([0-9a-fA-F]*)\.?([0-9a-fA-F]*)(?:[pP]([+-]?\d+))?$/.exec(text);
	if (!parts || (parts[1] === "" && parts[2] === "")) return Number.NaN;
	const digits = BigInt(`0x${parts[1]}${parts[2]}`);
	return Number(digits) * 2 ** (Number(parts[3] ?? 0) - 4 * parts[2]!.length);
}

const SMALLEST_NORMAL = 2 ** -1022;

/** Reads a number with a fraction or an exponent as C does; `undefined` if it is none or does not fit. */
function parseFloat64(text: string): number | undefined {
	if (/^0[xX]/.test(text)) {
		const value = parseHexFloat(text);
		return Number.isNaN(value) ? undefined : value;
	}
	if (/^inf(?:inity)?$/i.test(text)) return Number.POSITIVE_INFINITY;
	if (/^nan$/i.test(text)) return Number.NaN;
	if (!/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return undefined;
	const value = Number(text);
	const isTooSmall = value < SMALLEST_NORMAL && /[1-9]/.test(text.replace(/[eE].*/, ""));
	return value === Number.POSITIVE_INFINITY || isTooSmall ? undefined : value;
}

const MAX_NUMBER_LENGTH = 319;
const MAX_UINT64 = (1n << 64n) - 1n;
const MIN_INT64 = 1n << 63n;

/** Reads a whole number in one of the notations `10`, `0x1f` and `0b11`; `undefined` if it is none or does not fit. */
function parseInteger(text: string, negative: boolean): LiteralValue | undefined {
	let value: bigint;
	if (/^\d+$/.test(text)) value = text.length < 16 ? BigInt(Number(text)) : BigInt(text);
	else if (/^0[xX][0-9a-fA-F]*$/.test(text) || /^0b[01]*$/.test(text)) value = text.length > 2 ? BigInt(text.toLowerCase()) : 0n;
	else return undefined;
	if (value > (negative ? MIN_INT64 : MAX_UINT64)) return undefined;
	return negative ? { type: "int64", value: -value } : { type: "uint64", value };
}

const numberDescription = describe("number");

export const numberRule: Rule<Literal> = rule("number", (parser) => {
	let type = parser.type;
	const negative = type === Token.Minus;
	if (negative || type === Token.Plus) {
		parser.pos++;
		type = parser.type;
	}
	if (type >= Token.EndOfStream) return undefined;
	let value: LiteralValue | undefined;
	if (type === Token.Number) {
		const text = parser.text.replaceAll("_", "");
		if (text.length <= MAX_NUMBER_LENGTH) {
			value = parseInteger(text, negative);
			if (!value && text.startsWith("0b")) return undefined;
			if (!value) value = float(parseFloat64(text), negative);
		}
	} else if (type === Token.BareWord && !isNanWithBrackets(parser)) {
		value = float(parseFloat64(parser.text), negative);
	}
	if (!value) {
		parser.expect(numberDescription);
		return undefined;
	}
	parser.pos++;
	return literal(value);
});

function float(value: number | undefined, negative: boolean): LiteralValue | undefined {
	return value === undefined ? undefined : { type: "float64", value: negative ? -value : value };
}

/** `nan(123)` is one number for C and none for SQL. */
function isNanWithBrackets(parser: Parser): boolean {
	return parser.isWord("nan") && /^\(\w*\)/.test(parser.sql.slice(parser.end, parser.end + 100));
}

const unsignedDescription = describe("unsigned integer");

export const unsignedIntegerRule: Rule<bigint> = rule("unsigned integer", (parser, hint) => {
	if (!parser.isValid()) return undefined;
	const { text } = parser;
	if (!/^\d+$/.test(text)) {
		if (hint) parser.expect(unsignedDescription);
		return undefined;
	}
	parser.pos++;
	return BigInt.asUintN(64, BigInt(text));
});

const NULL = keyword("NULL");

export const nullRule: Rule<Literal> = rule("NULL", (parser) => (parser.keyword(NULL) ? literal({ type: "null" }) : undefined));

const TRUE = keyword("true");
const FALSE = keyword("false");

export const boolRule: Rule<Literal> = rule("bool", (parser) => {
	if (parser.keyword(TRUE)) return literal({ type: "bool", value: true });
	return parser.keyword(FALSE) ? literal({ type: "bool", value: false }) : undefined;
});

const stringDescription = describe("string literal");

/** The value of `'text'` or `$tag$text$tag$`. */
export const stringRule: Rule<string> = rule("string literal", (parser, hint) => {
	const { type } = parser;
	if (type !== Token.StringLiteral && type !== Token.HereDoc) return undefined;
	const { text } = parser;
	let value: string;
	if (type === Token.HereDoc) {
		const mark = text.indexOf("$", 1) + 1;
		value = text.slice(mark, text.length - mark);
	} else {
		try {
			value = unquote(text);
		} catch {
			if (hint) parser.expect(stringDescription);
			return undefined;
		}
	}
	parser.pos++;
	return value;
});

export const literalRule: Rule<Literal> = rule("literal", (parser) => {
	const constant = nullRule(parser) ?? numberRule(parser) ?? boolRule(parser);
	if (constant) return constant;
	const text = stringRule(parser);
	return text === undefined ? undefined : stringLiteral(text);
});

/** An array or a tuple of constants. */
function collectionRule(type: "array" | "tuple", open: number, close: number): Rule<Literal> {
	const separatorDescription = describe("comma or closing bracket");
	const closeDescription = describe(tokenNames[close]!);
	const collection: Rule<Literal> = rule("collection of literals", (parser, hint) => {
		if (parser.type !== open) return undefined;
		parser.pos++;
		const value: LiteralValue[] = [];
		for (let next = parser.type; next < Token.EndOfStream; next = parser.type) {
			if (value.length > 0) {
				if (next === close) {
					// `(1)` is just a number in brackets.
					if (type === "tuple" && value.length === 1) return undefined;
					parser.pos++;
					return literal({ type, value });
				}
				if (next !== Token.Comma) {
					if (hint) parser.expect(separatorDescription);
					return undefined;
				}
				parser.pos++;
			}
			const element = literalRule(parser) ?? collection(parser);
			if (!element) return undefined;
			value.push(element.value);
		}
		if (hint) parser.expect(closeDescription);
		return undefined;
	});
	return collection;
}

const tuple = collectionRule("tuple", Token.OpeningRoundBracket, Token.ClosingRoundBracket);
const array = collectionRule("array", Token.OpeningSquareBracket, Token.ClosingSquareBracket);

export const tupleOfLiteralsRule: Rule<Literal> = rule("tuple_cast", (parser) => tuple(parser));
export const arrayOfLiteralsRule: Rule<Literal> = rule("array_cast", (parser) => array(parser));

interface OpenCollection {
	type: "array" | "tuple" | "map";
	close: number;
	values: LiteralValue[];
}

/** Starts a collection if there is an opening bracket. */
function openCollection(parser: Parser): OpenCollection | undefined {
	const { type } = parser;
	const isTuple = type === Token.OpeningRoundBracket;
	if (!isTuple && type !== Token.OpeningSquareBracket && type !== Token.OpeningCurlyBrace) return undefined;
	parser.pos++;
	return { type: isTuple ? "tuple" : type === Token.OpeningSquareBracket ? "array" : "map", close: type + 1, values: [] };
}

function closeCollection({ type, values }: OpenCollection): LiteralValue {
	if (type !== "map") return { type, value: values };
	const pairs: [LiteralValue, LiteralValue][] = [];
	for (let i = 0; i < values.length; i += 2) pairs.push([values[i]!, values[i + 1]!]);
	return { type, value: pairs };
}

/** Maps, arrays and tuples of constants in each other, for example `{'a': [1, 2]}`. */
export const anyCollectionRule: Rule<Literal> = rule("combination of maps, arrays, tuples", (parser) => {
	const open: OpenCollection[] = [];
	const first = openCollection(parser);
	if (first) open.push(first);
	while (open.length > 0) {
		const current = open.at(-1)!;
		const { values } = current;
		if (parser.token(current.close)) {
			const value = closeCollection(open.pop()!);
			const outer = open.at(-1);
			if (!outer) return literal(value);
			outer.values.push(value);
			continue;
		}
		if (values.length > 0 && !parser.token(Token.Comma)) return undefined;
		if (current.type === "map") {
			const key = literalRule(parser);
			if (!key || !parser.token(Token.Colon)) return undefined;
			values.push(key.value);
		}
		const element = literalRule(parser);
		if (element) values.push(element.value);
		else {
			const inner = openCollection(parser);
			if (!inner) return undefined;
			open.push(inner);
		}
	}
	return undefined;
});
