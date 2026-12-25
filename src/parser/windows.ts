import { DbError } from "../common/errors.ts";
import type { Expression, FunctionCall, WindowBound, WindowDefinition } from "./ast.ts";
import { expressionRule, expressions, nonEmptyExpressions, orderByList } from "./expressions.ts";
import { nameRule } from "./identifiers.ts";
import { Token } from "./lexer.ts";
import { type Keyword, keyword, type Parser, type Rule, rule } from "./parser.ts";

/** What can follow a call: `FILTER (WHERE …)` and `OVER …`; and the `WINDOW` clause. */

const WHERE = keyword("WHERE");

const filterRule: Rule<Expression> = rule("filter", (parser) => {
	if (!parser.token(Token.OpeningRoundBracket) || !parser.keyword(WHERE)) return undefined;
	const conditions = expressions(parser);
	if (conditions?.length !== 1 || !parser.token(Token.ClosingRoundBracket)) return undefined;
	return conditions[0];
});

const ROWS = keyword("ROWS");
const GROUPS = keyword("GROUPS");
const RANGE = keyword("RANGE");
const BETWEEN = keyword("BETWEEN");
const UNBOUNDED = keyword("UNBOUNDED");
const PRECEDING = keyword("PRECEDING");
const FOLLOWING = keyword("FOLLOWING");
const AND = keyword("AND");
const CURRENT_ROW = keyword("CURRENT ROW");
const PARTITION_BY = keyword("PARTITION BY");
const ORDER_BY = keyword("ORDER BY");
const AS = keyword("AS");

function parseBound(parser: Parser, isStart: boolean): WindowBound | undefined {
	if (parser.keyword(CURRENT_ROW)) return { type: "current", preceding: false };
	const bound: WindowBound = { type: "unbounded", preceding: false };
	if (!parser.keyword(UNBOUNDED)) {
		const offset = expressionRule(parser);
		if (!offset) return undefined;
		bound.type = "offset";
		bound.offset = offset;
	}
	if (parser.keyword(PRECEDING)) bound.preceding = true;
	else if (!parser.keyword(FOLLOWING)) return undefined;
	if (bound.type === "unbounded" && bound.preceding !== isStart) {
		throw new DbError("BAD_ARGUMENTS", isStart ? "Frame start cannot be UNBOUNDED FOLLOWING" : "Frame end cannot be UNBOUNDED PRECEDING");
	}
	return bound;
}

/** Reads all of a definition but the name of the window it builds on. */
function parseDefinitionParts(parser: Parser, node: WindowDefinition): boolean {
	if (parser.keyword(PARTITION_BY)) {
		const columns = nonEmptyExpressions(parser);
		if (!columns) return false;
		node.partitionBy = columns;
	}
	if (parser.keyword(ORDER_BY)) {
		const columns = orderByList(parser);
		if (!columns) return false;
		node.orderBy = columns;
	}
	const type = parser.keyword(ROWS) ? "rows" : parser.keyword(GROUPS) ? "groups" : parser.keyword(RANGE) ? "range" : undefined;
	if (!type) return true;
	const hasEnd = parser.keyword(BETWEEN);
	const begin = parseBound(parser, true);
	if (!begin) return false;
	let end: WindowBound | undefined = { type: "current", preceding: false };
	if (hasEnd) {
		if (!parser.keyword(AND)) return false;
		end = parseBound(parser, false);
		if (!end) return false;
	}
	node.frame = { type, begin, end };
	return true;
}

export const windowDefinitionRule: Rule<WindowDefinition> = rule("window definition", (parser) => {
	if (!parser.token(Token.OpeningRoundBracket)) return undefined;
	const node: WindowDefinition = { kind: "window_definition" };
	// A definition can start with the name of another window, which looks the same as a keyword.
	if (parseDefinitionParts(parser, node) && parser.token(Token.ClosingRoundBracket)) return node;
	const parentName = nameRule(parser);
	if (parentName === undefined) return undefined;
	node.parentName = parentName;
	return parseDefinitionParts(parser, node) && parser.token(Token.ClosingRoundBracket) ? node : undefined;
});

/** Reads `name` or `(definition)` behind `OVER` into the call. */
const windowReferenceRule = (node: FunctionCall): Rule<true> =>
	rule("window reference", (parser) => {
		if (parser.type !== Token.OpeningRoundBracket) {
			const name = nameRule(parser);
			if (name === undefined) return undefined;
			node.windowName = name;
			return true;
		}
		const definition = windowDefinitionRule(parser);
		if (!definition) return undefined;
		node.window = definition;
		return true;
	});

/** Reads `FILTER (WHERE …)` and `OVER …` behind a call; `false` if there is one of them but it is wrong. */
export function parseFilterAndOver(parser: Parser, node: FunctionCall, filter: Keyword, over: Keyword): boolean {
	if (parser.keyword(filter)) {
		const condition = filterRule(parser);
		if (!condition) return false;
		node.name += "_if";
		node.args.push(condition);
	}
	return !parser.keyword(over) || windowReferenceRule(node)(parser) !== undefined;
}

export interface NamedWindow {
	name: string;
	definition: WindowDefinition;
}

/** `name AS (…), …` behind `WINDOW`. */
export const windowListRule: Rule<NamedWindow[]> = rule("WINDOW clause", (parser) => {
	const windows: NamedWindow[] = [];
	do {
		const name = nameRule(parser);
		if (name === undefined || !parser.keyword(AS)) return undefined;
		const definition = windowDefinitionRule(parser);
		if (!definition) return undefined;
		windows.push({ name, definition });
	} while (parser.silently(() => parser.token(Token.Comma)));
	return windows;
});
