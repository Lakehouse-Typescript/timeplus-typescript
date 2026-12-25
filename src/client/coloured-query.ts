import { Lexer, Token } from "../parser/lexer.ts";

/** Colours in a query that the client shows after it was read, with the layout of Proton. */

const KEYWORD = "\x1b[1m";
const IDENTIFIER = "\x1b[0;36m";
const FUNCTION = "\x1b[0;33m";
const OPERATOR = "\x1b[1;33m";
const ALIAS = "\x1b[0;32m";
const PARAMETER = "\x1b[1;36m";
const NONE = "\x1b[0m";

/** Capital words that are operators. */
const operatorWords = new Set("AND OR NOT IN GLOBAL LIKE ILIKE REGEXP IS DIV MOD".split(" "));
/** Behind these words come expressions, also in statements that are no queries. */
const beforeExpressions = new Set("SELECT BY KEY TTL WHERE DEFAULT ALIAS CHECK CONSTRAINT DESCRIBE".split(" "));
const operators = new Set<number>(
	(
		["Plus", "Minus", "Slash", "Percent", "Arrow", "Equals", "NotEquals", "Less", "Greater", "LessOrEquals", "GreaterOrEquals"] as const
	).map((name) => Token[name]),
);

interface Piece {
	type: number;
	text: string;
	/** There is white space before it. */
	isApart: boolean;
}

function piecesOf(text: string): Piece[] {
	const pieces: Piece[] = [];
	const lexer = new Lexer(text);
	let isApart = false;
	for (let type = lexer.next(); type !== Token.EndOfStream; type = lexer.next()) {
		if (type !== Token.Whitespace) pieces.push({ type, text: text.slice(lexer.begin, lexer.end), isApart });
		isApart = type === Token.Whitespace;
	}
	return pieces;
}

const isCapital = ({ type, text }: Piece): boolean => type === Token.BareWord && /^[A-Z][A-Z_]*$/.test(text);
const isWord = ({ type }: Piece): boolean => type === Token.BareWord || type === Token.QuotedIdentifier;

const lastOfOperand = new Set<number>([
	...[Token.BareWord, Token.QuotedIdentifier, Token.Number, Token.StringLiteral],
	...[Token.ClosingRoundBracket, Token.ClosingSquareBracket],
]);

/** Gives each token its colour; `text` is a query that was written by the formatter, so its keywords are in capitals. */
export function colourQuery(text: string): string {
	const pieces = piecesOf(text);
	const styles: string[] = [];
	/** For each open bracket: the colour of the other one, and what is plain within it. */
	const brackets: { style: string; isPlain: boolean }[] = [];
	const [first, second] = pieces;
	const isQuery = !first || !isCapital(first) || ["SELECT", "WITH", "EXPLAIN"].includes(first.text);
	const isDefinition = first !== undefined && ["CREATE", "ALTER", "ATTACH"].includes(first.text);
	const isInsert = first?.text === "INSERT" && second?.text === "INTO";
	let inExpression = isQuery;
	let inSettings = false;
	let isPlain = false;

	const keywordStyle = (word: string, before: Piece | undefined, after: Piece | undefined, i: number): string => {
		const isUnit = before?.type === Token.Number && pieces[i - 2]?.text === "INTERVAL";
		if (isUnit || word === "INTERVAL" || word === "OVER") return "";
		if (word === "NULL") return before?.text === "NOT" || before?.text === "IS" ? OPERATOR : "";
		if (operatorWords.has(word) && inExpression && after?.text !== "EXISTS") return OPERATOR;
		inSettings = ["SETTINGS", "SETTING", "SET"].includes(word);
		if (beforeExpressions.has(word)) inExpression = true;
		else if (!isQuery && ["INTO", "ENGINE", "INDEX", "COMMENT", "SETTINGS"].includes(word)) inExpression = false;
		return KEYWORD;
	};

	const nameStyle = (piece: Piece, before: Piece | undefined, after: Piece | undefined, i: number): string => {
		const isCall = after?.type === Token.OpeningRoundBracket && !after.isApart;
		if (inSettings || /^(true|false|\d.*)$/.test(piece.text) || (before?.type === Token.Number && !piece.isApart)) return "";
		if (before?.text === "FORMAT") return isInsert ? "" : IDENTIFIER;
		if (before?.text === "AS" && styles[i - 1] === KEYWORD) return ALIAS;
		if (before?.text === "=" && pieces[i - 2]?.text === "ENGINE") return FUNCTION;
		if (isDefinition && (before?.type === Token.QuotedIdentifier || before?.text === "TYPE")) return FUNCTION;
		if (isInsert && !inExpression) return brackets.length > 0 ? IDENTIFIER : "";
		if (!inExpression) return isCall && (brackets.length > 0 || !isDefinition) ? FUNCTION : "";
		return isCall ? FUNCTION : isDefinition && after && isWord(after) && !isCapital(after) ? "" : IDENTIFIER;
	};

	for (const [i, piece] of pieces.entries()) {
		const { type } = piece;
		const before = pieces[i - 1];
		const after = pieces[i + 1];
		const isBehindOperand = before !== undefined && lastOfOperand.has(before.type) && styles[i - 1] !== KEYWORD;
		let style = "";
		if (isWord(piece)) {
			if (isCapital(piece) && before?.text !== "FORMAT") style = isPlain ? "" : keywordStyle(piece.text, before, after, i);
			else style = nameStyle(piece, before, after, i);
		} else if (type === Token.OpeningRoundBracket) {
			const isFunction =
				before !== undefined && !piece.isApart && (styles[i - 1] === FUNCTION || before.type === Token.ClosingRoundBracket);
			style = isFunction ? FUNCTION : "";
			brackets.push({ style, isPlain });
			if (before?.text === "OVER") isPlain = true;
		} else if (type === Token.ClosingRoundBracket) {
			const open = brackets.pop();
			style = open?.style ?? "";
			isPlain = open?.isPlain ?? false;
		} else if (type === Token.OpeningSquareBracket) {
			style = isBehindOperand && !piece.isApart && inExpression ? OPERATOR : "";
			brackets.push({ style, isPlain });
		} else if (type === Token.ClosingSquareBracket) style = brackets.pop()?.style ?? "";
		else if (type === Token.OpeningCurlyBrace) {
			style = PARAMETER;
		} else if (type === Token.ClosingCurlyBrace || (type === Token.Colon && styles[i - 2] === PARAMETER)) style = PARAMETER;
		else if (type === Token.Dot && after?.type === Token.Number) style = OPERATOR;
		else if (type === Token.Asterisk && isBehindOperand && piece.isApart) style = OPERATOR;
		else if (operators.has(type) && !inSettings) {
			const isSign = type === Token.Minus && !isBehindOperand && after?.type === Token.Number;
			style = isSign || before?.text === "ENGINE" ? "" : OPERATOR;
		}
		styles.push(style);
	}
	let coloured = "";
	let at = 0;
	for (const [i, { text: part }] of pieces.entries()) {
		const begin = text.indexOf(part, at);
		coloured += text.slice(at, begin) + (styles[i] === "" ? part : `${styles[i]}${part}${NONE}`);
		at = begin + part.length;
	}
	return coloured + text.slice(at);
}
