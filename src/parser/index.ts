import { DbError } from "../common/errors.ts";
import type { TypeNode } from "../types/type-text.ts";
import type { ColumnDeclaration, Expression, SelectUnion, Statement } from "./ast.ts";
import { columnListRule } from "./columns.ts";
import { typeRule } from "./data-type.ts";
import { aliasedExpression } from "./identifiers.ts";
import { Token } from "./lexer.ts";
import { describe, Parser, type ParserOptions, type Rule } from "./parser.ts";
import { selectUnionRule } from "./select.ts";
import { queryRule } from "./statements.ts";
import { lexicalErrorMessage, syntaxErrorMessage, unmatchedBracketsMessage } from "./syntax-error.ts";

/** Reading of queries into syntax trees, and what else has to do with their text. */

export * from "./ast.ts";
export { type AnyNode, children, cloneNode, mapChildren, walk } from "./children.ts";
export { aliasOrColumnName, columnName, columnNameWithoutAlias } from "./column-name.ts";
export { type FormatOptions, formatNode, type PrintableNode } from "./format.ts";
export { toOneLineQuery } from "./lexer.ts";
export type { ParserOptions } from "./parser.ts";
export { backQuote, backQuoteIfNeeded, formatLiteral, quoteString } from "./quoting.ts";

interface ParseOptions extends ParserOptions {
	/** What is parsed, for messages. */
	description?: string;
}

interface Parsed<T> {
	node: T;
	/** Where the parser stopped. For `INSERT` with data it is a place inside of them. */
	end: number;
}

const endOfQuery = describe("end of query");

/** Reads one thing at a place of a text, up to its end or a semicolon. With `allowMore` other queries can follow. */
function parseAt<T>(sql: string, start: number, parseRule: Rule<T>, options: ParseOptions, allowMore: boolean): Parsed<T> {
	const parser = new Parser(sql, start, options);
	const { description = "" } = options;
	const place = { sql, start, description };
	const fail = (message: string): never => {
		throw new DbError("SYNTAX_ERROR", message);
	};
	if (parser.isEnd() || parser.type === Token.Semicolon) fail("Empty query");
	const node = parseRule(parser);
	const last = parser.lastToken();
	if (node !== undefined && (node as { dataStart?: number }).dataStart !== undefined) return { node, end: last.end };
	if (last.type > Token.EndOfStream) fail(lexicalErrorMessage(place, last));
	const brackets = unmatchedBracketsMessage(place, parser);
	if (brackets !== undefined) fail(brackets);
	if (node === undefined) return fail(syntaxErrorMessage(place, last, parser.expected()));
	if (!parser.isEnd() && parser.type !== Token.Semicolon) {
		parser.expect(endOfQuery, last.begin);
		fail(syntaxErrorMessage(place, last, parser.expected()));
	}
	while (parser.type === Token.Semicolon) parser.pos++;
	if (!allowMore && !parser.isEnd()) {
		const reason = `${description === "" ? "" : ". "}Multi-statements are not allowed`;
		fail(syntaxErrorMessage({ sql, start, description: reason }, last, []));
	}
	return { node, end: last.end };
}

/** Reads one statement. Throws `SYNTAX_ERROR` if there is something else behind it. */
export function parseStatement(sql: string, options: ParserOptions = {}): Statement {
	return parseAt(sql, 0, queryRule, options, false).node;
}

/** Reads an expression, which can have an alias. */
export function parseExpression(sql: string, options: ParserOptions = {}): Expression {
	return parseAt(sql, 0, aliasedExpression, { description: "expression", ...options }, false).node;
}

/** Reads the text of a type. */
export function parseDataType(text: string, options: ParserOptions = {}): TypeNode {
	return parseAt(text, 0, typeRule, { description: "data type", ...options }, false).node;
}

/** Reads columns with their types, defaults and so on, such as `a int, b string default 'x'`. */
export function parseColumns(text: string, options: ParserOptions = {}): ColumnDeclaration[] {
	return parseAt(text, 0, columnListRule, { description: "columns declaration list", ...options }, false).node;
}

/** Reads `SELECT` queries with `UNION`, `EXCEPT` or `INTERSECT` between them. */
export function parseSelect(sql: string, options: ParserOptions = {}): SelectUnion {
	return parseAt(sql, 0, selectUnionRule, options, false).node;
}

/** One of several statements in a text. */
export interface StatementInText {
	statement: Statement;
	/** Its text without the semicolon; for `INSERT` with its data. */
	begin: number;
	end: number;
}

/**
 * Reads several statements with semicolons between them, as Proton does for scripts and the HTTP interface.
 * The data of `INSERT` end with the line; `dataStart` counts from the start of the whole text.
 */
export function parseStatements(sql: string, options: ParserOptions = {}): StatementInText[] {
	const statements: StatementInText[] = [];
	const between = /[\s;]*/y;
	for (let at = 0; at < sql.length; ) {
		const { node, end: parsedEnd } = parseAt(sql, at, queryRule, options, true);
		let end = parsedEnd;
		if (node.kind === "insert" && node.dataStart !== undefined) {
			const newline = sql.indexOf("\n", node.dataStart);
			end = newline < 0 ? sql.length : newline;
		}
		statements.push({ statement: node, begin: at, end });
		between.lastIndex = end;
		between.exec(sql);
		at = between.lastIndex;
	}
	return statements;
}
