import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import type { TypeNode } from "../types/type-text.ts";
import type { ColumnDeclaration, Expression, FunctionCall, SelectUnion, Statement } from "./ast.ts";
import { columnListRule } from "./columns.ts";
import { typeRule } from "./data-type.ts";
import { expressionRule } from "./expressions.ts";
import { aliasedExpression } from "./identifiers.ts";
import { Token } from "./lexer.ts";
import { describe, list, Parser, type ParserOptions, type Rule } from "./parser.ts";
import { selectUnionRule } from "./select.ts";
import { callRule } from "./simple-expressions.ts";
import { queryRule } from "./statements.ts";
import { lexicalErrorMessage, syntaxErrorMessage, unmatchedBracketsMessage } from "./syntax-error.ts";

/** Entry points: reading of whole texts, and the messages if they are wrong. */

export interface ParseOptions extends ParserOptions {
	/** What is parsed, for messages. */
	description?: string;
}

interface Parsed<T> {
	node: T;
	/** Where the parser stopped. For `INSERT` with data it is a place inside of them. */
	end: number;
}

/** How queries that can have pipes are named in messages. */
export const pipeDescription = "querypipe";
const endOfQuery = describe("end of query");

/**
 * Reads one thing at a place of a text, up to its end or a semicolon. With `allowMore` other queries can follow.
 * If the text is wrong it gives `undefined`, or with `takesNotes` it throws an error that tells what was expected.
 */
function tryParse<T>(
	sql: string,
	start: number,
	parseRule: Rule<T>,
	options: ParseOptions,
	allowMore: boolean,
	takesNotes: boolean,
): Parsed<T> | undefined {
	const parser = new Parser(sql, start, options, takesNotes);
	const { description = "" } = options;
	const place = { sql, start, description };
	const fail = (getMessage: () => string): undefined => {
		if (takesNotes) throw new DbError("SYNTAX_ERROR", getMessage());
	};
	if (parser.isEnd() || parser.type === Token.Semicolon) return fail(() => "Empty query");
	const node = parseRule(parser);
	const last = parser.lastToken();
	if (node !== undefined && (node as { dataStart?: number }).dataStart !== undefined) return { node, end: last.end };
	if (last.type > Token.EndOfStream) return fail(() => lexicalErrorMessage(place, last));
	const brackets = unmatchedBracketsMessage(place, parser);
	if (brackets !== undefined) return fail(() => brackets);
	if (node === undefined) return fail(() => syntaxErrorMessage(place, last, parser.expected()));
	if (!parser.isEnd() && parser.type !== Token.Semicolon) {
		if (description !== pipeDescription) parser.expect(endOfQuery, last.begin);
		return fail(() => syntaxErrorMessage(place, last, parser.expected()));
	}
	while (parser.type === Token.Semicolon) parser.pos++;
	if (!allowMore && !parser.isEnd()) {
		const reason = `${description === "" ? "" : ". "}Multi-statements are not allowed`;
		return fail(() => syntaxErrorMessage({ sql, start, description: reason }, last, []));
	}
	return { node, end: last.end };
}

/** Notes for messages take time, so there are none until a text turns out to be wrong. */
function parseAt<T>(sql: string, start: number, parseRule: Rule<T>, options: ParseOptions, allowMore: boolean): Parsed<T> {
	return tryParse(sql, start, parseRule, options, allowMore, false) ?? tryParse(sql, start, parseRule, options, allowMore, true)!;
}

/** Reads one statement. Throws `SYNTAX_ERROR` if there is something else behind it. */
export function parseStatement(sql: string, options: ParseOptions = {}): Statement {
	return parseAt(sql, 0, queryRule, options, false).node;
}

/** Reads an expression, which can have an alias. */
export function parseExpression(sql: string, options: ParserOptions = {}): Expression {
	return parseAt(sql, 0, aliasedExpression, { description: "expression", ...options }, false).node;
}

/** Reads an expression that a setting has. */
export function parseSettingExpression(sql: string, description: string, settings: Settings): Expression {
	const options = { description, maxSize: settings.number("max_query_size"), maxDepth: settings.number("max_parser_depth") };
	return parseAt(sql, 0, expressionRule, options, false).node;
}

/** Reads expressions with commas between them. */
export function parseExpressions(sql: string, options: ParseOptions = {}): Expression[] {
	return parseAt(sql, 0, list(aliasedExpression, undefined, false), { description: "expressions", ...options }, false).node;
}

/** Reads the call of a function. */
export function parseCall(sql: string, options: ParseOptions = {}): FunctionCall {
	return parseAt(sql, 0, callRule, options, false).node;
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

/** Reads the statement that starts at a place of a text. Other things can follow behind a semicolon. `end` is where the statement ends without it. */
export function parseNextStatement(sql: string, start: number, options: ParserOptions = {}): { statement: Statement; end: number } {
	const { node, end } = parseAt(sql, start, queryRule, options, true);
	return { statement: node, end };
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
