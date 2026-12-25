import { DbError } from "../common/errors.ts";
import type { Expression, SelectQuery, SelectUnion, UnionMode, WithItem } from "./ast.ts";
import { emitRule } from "./emit.ts";
import { nonEmptyExpressions, nonEmptyLooseExpressions, orderByList, subqueryRule } from "./expressions.ts";
import { aliasedExpression, nameRule } from "./identifiers.ts";
import { Token } from "./lexer.ts";
import { literal, numberRule } from "./literals.ts";
import { interpolateElementRule } from "./order-by.ts";
import { keyword, list, type Parser, parseMany, type Rule, rule } from "./parser.ts";
import { settingsListRule } from "./settings.ts";
import { syntaxError } from "./syntax-error.ts";
import { tablesRule } from "./tables.ts";
import { windowListRule } from "./windows.ts";

/** `SELECT` with all its clauses, and `UNION`, `EXCEPT` and `INTERSECT` of such queries. */

const WITH = keyword("WITH");
const SELECT = keyword("SELECT");
const ALL = keyword("ALL");
const DISTINCT = keyword("DISTINCT");
const DISTINCT_ON = keyword("DISTINCT ON");
const TOP = keyword("TOP");
const WITH_TIES = keyword("WITH TIES");
const FROM = keyword("FROM");
const PREWHERE = keyword("PREWHERE");
const WHERE = keyword("WHERE");
const PARTITION_BY = keyword("PARTITION BY");
const SHUFFLE_BY = keyword("SHUFFLE BY");
const GROUP_BY = keyword("GROUP BY");
const ROLLUP = keyword("ROLLUP");
const CUBE = keyword("CUBE");
const GROUPING_SETS = keyword("GROUPING SETS");
const TOTALS = keyword("TOTALS");
const HAVING = keyword("HAVING");
const WINDOW = keyword("WINDOW");
const ORDER_BY = keyword("ORDER BY");
const INTERPOLATE = keyword("INTERPOLATE");
const LIMIT = keyword("LIMIT");
const OFFSET = keyword("OFFSET");
const BY = keyword("BY");
const ROW = keyword("ROW");
const ROWS = keyword("ROWS");
const FETCH = keyword("FETCH");
const FIRST = keyword("FIRST");
const NEXT = keyword("NEXT");
const ONLY = keyword("ONLY");
const EMIT = keyword("EMIT");
const SETTINGS = keyword("SETTINGS");
const AS = keyword("AS");

/** `name AS (SELECT …)` or `expression AS name` */
const withItemRule: Rule<WithItem> = rule("WITH element", (parser) => {
	const start = parser.pos;
	const name = nameRule(parser);
	const query = name !== undefined && parser.keyword(AS) ? subqueryRule(parser) : undefined;
	if (query) return { kind: "with_subquery", name: name!, query };
	parser.pos = start;
	const expression = aliasedExpression(parser);
	return expression && { kind: "with_expression", expression };
});

const withItems = list(withItemRule);

/** Reads `ALL`, `DISTINCT`, `DISTINCT ON (…)` and `TOP 10` in front of the columns. */
function parseSelectWords(parser: Parser, node: SelectQuery): boolean {
	let hasAll = parser.keyword(ALL);
	if (parser.keyword(DISTINCT_ON)) {
		if (!parser.token(Token.OpeningRoundBracket)) return false;
		const columns = nonEmptyLooseExpressions(parser);
		if (!columns || !parser.token(Token.ClosingRoundBracket)) return false;
		node.limitBy = { limit: literal({ type: "uint64", value: 1n }), by: columns };
	} else if (parser.keyword(DISTINCT)) node.distinct = true;
	if (!hasAll) hasAll = parser.keyword(ALL);
	if (hasAll && (node.distinct || node.limitBy)) return false;
	if (parser.keyword(TOP)) {
		const hasBrackets = parser.token(Token.OpeningRoundBracket);
		const limit = numberRule(parser);
		if (!limit || (hasBrackets && !parser.token(Token.ClosingRoundBracket))) return false;
		node.limit = limit;
		if (parser.keyword(WITH_TIES)) node.limitWithTies = true;
	}
	return true;
}

/** The sets of `GROUPING SETS`: lists in brackets or single expressions. */
const groupingSetsRule: Rule<Expression[][]> = rule("grouping sets expression", (parser) => groupingSetsElementsRule(parser));
const groupingSetsElementsRule: Rule<Expression[][]> = rule("grouping sets expression elements", (parser) => {
	const sets: Expression[][] = [];
	do {
		if (parser.token(Token.OpeningRoundBracket)) {
			const set = groupingSet(parser);
			if (!set) return undefined;
			if (!parser.token(Token.ClosingRoundBracket)) break;
			sets.push(set);
		} else {
			const column = aliasedExpression(parser);
			if (!column) return undefined;
			sets.push([column]);
		}
	} while (parser.token(Token.Comma));
	return sets;
});
const groupingSet = list((parser) => aliasedExpression(parser));

/** Reads what stands behind `GROUP BY`, and `WITH ROLLUP`, `WITH CUBE` and `WITH TOTALS`. */
function parseGroupBy(parser: Parser, node: SelectQuery): boolean {
	let hasSets = false;
	if (parser.keyword(ROLLUP)) node.withRollup = true;
	else if (parser.keyword(CUBE)) node.withCube = true;
	else hasSets = parser.keyword(GROUPING_SETS);
	const hasBrackets = hasSets || node.withRollup === true || node.withCube === true;
	if (hasBrackets && !parser.token(Token.OpeningRoundBracket)) return false;
	if (hasSets) {
		const sets = groupingSetsRule(parser);
		if (!sets) return false;
		node.groupingSets = sets;
	} else {
		const columns = nonEmptyLooseExpressions(parser);
		if (!columns) return false;
		node.groupBy = columns;
	}
	return !hasBrackets || parser.token(Token.ClosingRoundBracket);
}

function parseGroupByModifiers(parser: Parser, node: SelectQuery): boolean {
	if (parser.keyword(WITH)) {
		if (parser.keyword(ROLLUP)) node.withRollup = true;
		else if (parser.keyword(CUBE)) node.withCube = true;
		else if (parser.keyword(GROUPING_SETS)) {
			// The columns are the sets here.
			node.groupingSets = (node.groupBy ?? []).map((column) => [column]);
			delete node.groupBy;
		} else if (parser.keyword(TOTALS)) node.withTotals = true;
		else return false;
	}
	if (parser.keyword(WITH)) {
		if (node.withTotals || !parser.keyword(TOTALS)) return false;
		node.withTotals = true;
	}
	return true;
}

const interpolateElements = list((parser) => interpolateElementRule(parser));
const interpolateList = rule("interpolate expression", (parser) => interpolateElements(parser));

function parseOrderBy(parser: Parser, node: SelectQuery): boolean {
	const columns = orderByList(parser);
	if (!columns) return false;
	node.orderBy = columns;
	if (!columns.some((column) => column.withFill) || !parser.keyword(INTERPOLATE)) return true;
	node.interpolate = [];
	if (!parser.token(Token.OpeningRoundBracket)) return true;
	const elements = interpolateList(parser);
	if (!elements) return false;
	node.interpolate = elements;
	return parser.token(Token.ClosingRoundBracket);
}

const tiesWithLimitBy = (): DbError =>
	new DbError("LIMIT_BY_WITH_TIES_IS_NOT_SUPPORTED", "Can not use WITH TIES alongside LIMIT BY/DISTINCT ON");

/** Reads `ROW` or `ROWS`. */
function parseRows(parser: Parser): boolean {
	if (!parser.keyword(ROW)) return parser.keyword(ROWS);
	if (parser.keyword(ROWS)) throw new DbError("ROW_AND_ROWS_TOGETHER", "Can not use ROW and ROWS together");
	return true;
}

interface LimitParts {
	limit: Expression;
	offset?: Expression;
}

/** Reads `length`, `offset, length` or `length OFFSET offset`, and `WITH TIES`; `ties` tells if that was there. */
function parseLimitParts(parser: Parser, allowTiesAfterOffset: boolean): (LimitParts & { ties: boolean }) | undefined {
	const first = aliasedExpression(parser);
	if (!first) return undefined;
	const hasComma = parser.token(Token.Comma, false);
	const hasOffset = !hasComma && parser.keyword(OFFSET, false);
	const second = hasComma || hasOffset ? aliasedExpression(parser) : undefined;
	if ((hasComma || hasOffset) && !second) return undefined;
	const ties = (!hasOffset || allowTiesAfterOffset) && parser.keyword(WITH_TIES);
	if (!second) return { limit: first, ties };
	return hasComma ? { limit: second, offset: first, ties } : { limit: first, offset: second, ties };
}

/** Reads what stands behind the first `LIMIT`, which can be `LIMIT n BY columns`. */
function parseLimit(parser: Parser, node: SelectQuery): boolean {
	const parts = parseLimitParts(parser, false);
	if (!parts) return false;
	const { ties, ...limit } = parts;
	if (ties) node.limitWithTies = true;
	const hasDistinctOn = node.limitBy !== undefined;
	if (ties && hasDistinctOn) throw tiesWithLimitBy();
	if (parser.keyword(BY)) {
		if (ties) throw tiesWithLimitBy();
		if (hasDistinctOn) throw syntaxError("Can not use DISTINCT ON alongside LIMIT BY");
		const by = nonEmptyLooseExpressions(parser);
		if (!by) return false;
		node.limitBy = { ...limit, by };
		return true;
	}
	if (node.limit) throw new DbError("TOP_AND_LIMIT_TOGETHER", "Can not use TOP and LIMIT together");
	Object.assign(node, limit);
	return true;
}

/** Reads `OFFSET 1 ROW FETCH FIRST 3 ROWS ONLY`; the first word was read. */
function parseOffsetFetch(parser: Parser, node: SelectQuery): boolean {
	const offset = aliasedExpression(parser);
	if (!offset) return false;
	node.offset = offset;
	if (!parseRows(parser) || !parser.keyword(FETCH)) return true;
	if (!node.orderBy) throw new DbError("OFFSET_FETCH_WITHOUT_ORDER_BY", "Can not use OFFSET FETCH clause without ORDER BY");
	if (parser.keyword(FIRST)) {
		if (parser.keyword(NEXT)) throw new DbError("FIRST_AND_NEXT_TOGETHER", "Can not use FIRST and NEXT together");
	} else if (!parser.keyword(NEXT)) return false;
	const limit = aliasedExpression(parser);
	if (!limit || !parseRows(parser)) return false;
	node.limit ??= limit;
	delete node.limitWithTies;
	if (parser.keyword(WITH_TIES)) node.limitWithTies = true;
	return node.limitWithTies || parser.keyword(ONLY);
}

/** Reads all clauses that have to do with the number of rows. */
function parseLimits(parser: Parser, node: SelectQuery): boolean {
	if (parser.keyword(LIMIT)) {
		if (!parseLimit(parser, node)) return false;
	} else if (parser.keyword(OFFSET, false) && !parseOffsetFetch(parser, node)) return false;
	if (parser.keyword(LIMIT)) {
		if (!node.limitBy || node.limit) return false;
		const parts = parseLimitParts(parser, true);
		if (!parts) return false;
		const { ties, ...limit } = parts;
		Object.assign(node, limit);
		if (ties) node.limitWithTies = true;
	}
	if (!node.orderBy && node.limitWithTies) {
		throw new DbError("WITH_TIES_WITHOUT_ORDER_BY", "Can not use WITH TIES without ORDER BY");
	}
	return true;
}

/** Reads a clause that is a keyword and one expression. */
function parseCondition(parser: Parser, node: SelectQuery, word: ReturnType<typeof keyword>, key: "where" | "prewhere" | "having") {
	if (!parser.keyword(word, key !== "prewhere")) return true;
	const condition = aliasedExpression(parser);
	if (condition) node[key] = condition;
	return condition !== undefined;
}

/** Reads everything behind the columns. In a pipe the table is the query in front, so there is no `FROM`. */
function parseClauses(parser: Parser, node: SelectQuery, inPipe: boolean): boolean {
	if (parser.keyword(FROM)) {
		if (inPipe) return false;
		const tables = tablesRule(parser);
		if (!tables) return false;
		node.from = tables;
	}
	if (!parseCondition(parser, node, PREWHERE, "prewhere") || !parseCondition(parser, node, WHERE, "where")) return false;
	for (const [word, key] of [
		[PARTITION_BY, "partitionBy"],
		[SHUFFLE_BY, "shuffleBy"],
	] as const) {
		if (!parser.keyword(word)) continue;
		const columns = nonEmptyExpressions(parser);
		if (!columns) return false;
		node[key] = columns;
	}
	if (node.partitionBy && node.shuffleBy) throw syntaxError("'PARTITION BY' and 'SHUFFLE BY' shall not be used together");
	if (parser.keyword(GROUP_BY) && !parseGroupBy(parser, node)) return false;
	if (!parseGroupByModifiers(parser, node) || !parseCondition(parser, node, HAVING, "having")) return false;
	if (parser.keyword(WINDOW)) {
		const windows = windowListRule(parser);
		if (!windows) return false;
		node.windows = windows;
	}
	if (parser.keyword(ORDER_BY) && !parseOrderBy(parser, node)) return false;
	if (!parseLimits(parser, node)) return false;
	if (parser.keyword(EMIT)) {
		const emit = emitRule(parser);
		if (!emit) return false;
		node.emit = emit;
	}
	if (parser.keyword(SETTINGS)) {
		const settings = settingsListRule(parser);
		if (!settings) return false;
		node.settings = settings.changes;
	}
	return true;
}

function parseSelectQuery(parser: Parser, inPipe: boolean): SelectQuery | undefined {
	const items = !inPipe && parser.keyword(WITH) ? (withItems(parser) ?? []) : undefined;
	if (items?.length === 0) return undefined;
	const node: SelectQuery = { kind: "select", ...(items && { with: items }), select: [] };
	if (!parser.keyword(SELECT) || !parseSelectWords(parser, node)) return undefined;
	const columns = nonEmptyLooseExpressions(parser);
	if (!columns) return undefined;
	node.select = columns;
	return parseClauses(parser, node, inPipe) ? node : undefined;
}

export const selectRule: Rule<SelectQuery> = rule("SELECT query", (parser) => parseSelectQuery(parser, false));
/** `SELECT` behind a pipe. */
export const pipedSelectRule: Rule<SelectQuery> = rule("SELECT query", (parser) => parseSelectQuery(parser, true));

const unionElementRule: Rule<SelectQuery | SelectUnion> = rule<SelectQuery | SelectUnion>(
	"SELECT query, subquery, possibly with UNION",
	(parser) => subqueryRule(parser)?.query ?? selectRule(parser),
);

const UNION = keyword("UNION");
const EXCEPT = keyword("EXCEPT");
const INTERSECT = keyword("INTERSECT");

const unionListRule: Rule<SelectUnion> = rule("list of union elements", (parser) => {
	const modes: UnionMode[] = [];
	const separator = (): boolean => {
		if (parser.keyword(UNION)) modes.push(parser.keyword(ALL) ? "all" : parser.keyword(DISTINCT) ? "distinct" : "unspecified");
		else if (parser.keyword(EXCEPT, false)) modes.push("except");
		else if (parser.keyword(INTERSECT, false)) modes.push("intersect");
		else return false;
		return true;
	};
	const queries = parseMany(parser, unionElementRule, separator, false);
	return queries && { kind: "union", queries, modes: modes.slice(0, queries.length - 1) };
});

/** One or more queries. */
export const selectUnionRule: Rule<SelectUnion> = rule("SELECT query, possibly with UNION", (parser) => {
	const union = unionListRule(parser);
	const [first] = union?.queries ?? [];
	return union?.queries.length === 1 && first!.kind === "union" ? first : union;
});
