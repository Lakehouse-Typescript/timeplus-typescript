import { DbError } from "../common/errors.ts";
import type { SelectQuery, SelectUnion, Statement } from "./ast.ts";
import { formatNode } from "./format.ts";
import { aliasedExpression } from "./identifiers.ts";
import { Token } from "./lexer.ts";
import { type ParseOptions, parseSelect, parseStatement, pipeDescription } from "./parse.ts";
import { keyword, Parser } from "./parser.ts";
import { pipedSelectRule, selectUnionRule } from "./select.ts";
import { lexicalErrorMessage, syntaxErrorMessage } from "./syntax-error.ts";

/**
 * Queries with pipes, `SELECT … | WHERE … | SELECT … | INSERT INTO table`, where every part takes the rows of the part
 * in front of it. They only work with the setting `enable_query_pipe`.
 */

const WHERE = keyword("WHERE");

const unionOf = (query: SelectQuery): SelectUnion => ({ kind: "union", queries: [query], modes: [] });

const fromQuery = (query: SelectUnion): Pick<SelectQuery, "from"> => ({
	from: [{ kind: "table", table: { kind: "table_expression", subquery: { kind: "subquery", query } } }],
});

/** Reads the part that starts at a place and puts the query in front of it into it. */
function parsePart(parser: Parser, input: SelectUnion): SelectUnion | undefined {
	const select = pipedSelectRule(parser);
	if (select) return unionOf({ ...select, ...fromQuery(input) });
	const where = parser.keyword(WHERE) ? aliasedExpression(parser) : undefined;
	return where && unionOf({ kind: "select", select: [{ kind: "asterisk" }], ...fromQuery(input), where });
}

/** The last part can also put the rows into a table: `INSERT INTO table (columns)` or `CREATE STREAM table`. */
function parseLastPart(text: string, input: SelectUnion, options: ParseOptions): Statement | undefined {
	const [, word] = /^\s*(INSERT|CREATE)\b/i.exec(text) ?? [];
	if (!word) return undefined;
	const definition = word.toUpperCase() === "CREATE" ? " ENGINE=MergeTree() ORDER BY tuple() AS" : "";
	return parseStatement(`${text.replace(/[\s;]+$/, "")}${definition} ${formatNode(input)}`, options);
}

/** Reads a statement which can have pipes. */
export function parseQueryPipe(sql: string, options: ParseOptions = {}): Statement {
	let parser = new Parser(sql, 0, options);
	const first = selectUnionRule(parser);
	const isPipe = (): boolean => parser.lastToken().type === Token.ErrorSinglePipeMark;
	if (!first || !isPipe()) return parseStatement(sql, { ...options, description: pipeDescription });
	// The words behind a query, such as `FORMAT`, are not allowed in front of a pipe.
	let query = parseSelect(sql.slice(0, parser.lastToken().begin), options);
	while (isPipe()) {
		const start = parser.lastToken().end;
		parser = new Parser(sql, start, options);
		const next = parsePart(parser, query);
		const last = parser.lastToken();
		const place = { sql, start, description: pipeDescription };
		if (last.type > Token.EndOfStream && !isPipe()) throw new DbError("SYNTAX_ERROR", lexicalErrorMessage(place, last));
		if (next && (isPipe() || parser.isEnd() || parser.type === Token.Semicolon)) {
			query = next;
			continue;
		}
		const statement = next ? undefined : parseLastPart(sql.slice(start), query, options);
		if (statement) return statement;
		throw new DbError("SYNTAX_ERROR", syntaxErrorMessage(place, last, parser.expected()));
	}
	return query;
}
