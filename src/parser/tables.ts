import type { JoinKind, JoinStrictness, TableExpression, TablesElement } from "./ast.ts";
import { expressions, subqueryRule } from "./expressions.ts";
import { aliasWithAsRule, aliasWithoutAsRule, isNamedFrom, quotedTableNameRule, tableNameRule } from "./identifiers.ts";
import { Token } from "./lexer.ts";
import { type Keyword, keyword, type Parser, type Rule, rule } from "./parser.ts";
import { conditionRule, tableFunctionRule } from "./simple-expressions.ts";
import { syntaxError } from "./syntax-error.ts";

/** The `FROM` clause. */

/** Reads something with a name behind it. */
function withAlias<T extends { kind: string; alias?: string }>(element: (parser: Parser) => T | undefined): Rule<T> {
	return rule("element of expression with optional alias", (parser) => {
		const node = element(parser);
		const alias = node && (isNamedFrom(node) ? aliasWithAsRule : aliasWithoutAsRule)(parser, false);
		if (alias !== undefined) node!.alias = alias;
		return node;
	});
}

const aliasedSubquery = withAlias((parser) => subqueryRule(parser));
const aliasedFunction = withAlias((parser) => tableFunctionRule(parser));
const aliasedName = withAlias((parser) => tableNameRule(parser));

const FINAL = keyword("FINAL");
const SAMPLE = keyword("SAMPLE");
const OFFSET = keyword("OFFSET");

type Ratio = NonNullable<TableExpression["sample"]>;

const MAX_POWER_OF_TEN = 19;
const powerOfTen = (exponent: number): bigint =>
	exponent < 0 ? 0n : exponent > MAX_POWER_OF_TEN ? (1n << 64n) - 1n : 10n ** BigInt(exponent);

/** Reads `0.1` or `1e-3` as a fraction of whole numbers. */
function parseDecimal(parser: Parser): Ratio | undefined {
	const parts = /^([+-]?\d*)(?:(\.)([+-]?\d*))?(?:[eE]([+-]?\d*))?/.exec(parser.text);
	if (!parts || (parts[1] === "" && !parts[2]) || parts[4] === "") return undefined;
	const digits = parts[3] ?? "";
	const scale = powerOfTen(digits.length);
	const exponent = Number(parts[4] ?? 0);
	let numerator = BigInt(parts[1] || 0) * scale + BigInt(digits || 0);
	let denominator = scale;
	if (exponent > 0) numerator *= powerOfTen(exponent);
	if (exponent < 0) denominator *= powerOfTen(-exponent);
	parser.pos++;
	return { numerator, denominator };
}

/** `SAMPLE 0.1`, `SAMPLE 1 / 10`, `SAMPLE 10000` */
const ratioRule: Rule<Ratio> = rule("Sample ratio or offset", (parser) => {
	const first = parseDecimal(parser);
	if (!first || parser.type !== Token.Slash) return first;
	parser.pos++;
	const second = parseDecimal(parser);
	return second && { numerator: first.numerator * second.denominator, denominator: first.denominator * second.numerator };
});

export const tableExpressionRule: Rule<TableExpression> = rule("table or subquery or table function", (parser) => {
	const node: TableExpression = { kind: "table_expression" };
	const source = aliasedSubquery(parser) ?? aliasedFunction(parser) ?? aliasedName(parser);
	if (!source) return undefined;
	const { alias } = source;
	delete source.alias;
	if (alias !== undefined) node.alias = alias;
	if (source.kind === "subquery") node.subquery = source;
	else if (source.kind === "function") node.func = source;
	else node.table = source;
	if (parser.keyword(FINAL)) node.final = true;
	if (parser.keyword(SAMPLE)) {
		const sample = ratioRule(parser);
		if (!sample) return undefined;
		node.sample = sample;
		if (parser.keyword(OFFSET)) {
			const offset = ratioRule(parser);
			if (!offset) return undefined;
			node.sampleOffset = offset;
		}
	}
	return node;
});

const LEFT_ARRAY_JOIN = keyword("LEFT ARRAY JOIN");
const INNER = keyword("INNER");
const ARRAY_JOIN = keyword("ARRAY JOIN");

const arrayJoinRule: Rule<TablesElement> = rule("array join", (parser) => {
	const left = parser.keyword(LEFT_ARRAY_JOIN);
	if (!left) {
		parser.keyword(INNER);
		if (!parser.keyword(ARRAY_JOIN)) return undefined;
	}
	const list = expressions(parser);
	return list && { kind: "array_join", left, expressions: list };
});

type Join = NonNullable<Extract<TablesElement, { kind: "table" }>["join"]>;

const localities = [
	[keyword("GLOBAL"), "global"],
	[keyword("LOCAL"), "local"],
] as const;

const strictnesses: readonly (readonly [Keyword, JoinStrictness])[] = [
	[keyword("ANY"), "any"],
	[keyword("ALL"), "all"],
	[keyword("ASOF"), "asof"],
	[keyword("SEMI"), "semi"],
	[keyword("ANTI"), "anti"],
	[keyword("ONLY"), "anti"],
	[keyword("LATEST"), "latest"],
];

const joinKinds: readonly (readonly [Keyword, JoinKind])[] = [
	[INNER, "inner"],
	[keyword("LEFT"), "left"],
	[keyword("RIGHT"), "right"],
	[keyword("FULL"), "full"],
	[keyword("CROSS"), "cross"],
];

const OUTER = keyword("OUTER");
const JOIN = keyword("JOIN");
const USING = keyword("USING");
const ON = keyword("ON");

/** Reads the first of some words that matches; the words are not noted as expected. */
function choose<T>(parser: Parser, options: readonly (readonly [Keyword, T])[]): T | undefined {
	return options.find(([word]) => parser.quietKeyword(word))?.[1];
}

/** Reads the words up to `JOIN`. The strictness can stand on either side of the kind. */
function parseJoinWords(parser: Parser): Join | undefined {
	const locality = choose(parser, localities);
	let strictness = choose(parser, strictnesses);
	const kind = choose(parser, joinKinds);
	strictness = choose(parser, strictnesses) ?? strictness ?? "unspecified";
	if (kind === "left" || kind === "right" || kind === "full") parser.quietKeyword(OUTER);
	const isFilter = strictness === "semi" || strictness === "anti";
	const type = kind ?? (isFilter ? "left" : "inner");
	if (strictness !== "unspecified" && type === "cross") throw syntaxError("You must not specify ANY or ALL for CROSS JOIN.");
	if (isFilter && type !== "left" && type !== "right") throw syntaxError("SEMI|ANTI JOIN should be LEFT or RIGHT.");
	return parser.keyword(JOIN) ? { ...(locality && { locality }), strictness, type } : undefined;
}

/** Reads `USING …` or `ON …`. */
function parseJoinCondition(parser: Parser, join: Join): boolean {
	if (parser.keyword(USING)) {
		const hasBrackets = parser.type === Token.OpeningRoundBracket;
		if (hasBrackets) parser.pos++;
		const columns = expressions(parser);
		if (!columns) return false;
		join.using = columns;
		if (!hasBrackets) return true;
		if (parser.type !== Token.ClosingRoundBracket) return false;
		parser.pos++;
		return true;
	}
	if (!parser.keyword(ON)) return false;
	const condition = conditionRule(parser);
	if (condition) join.on = condition;
	return condition !== undefined;
}

const TABLES = "table, table function, subquery or list of joined tables";

const firstTableRule: Rule<TablesElement> = rule(TABLES, (parser) => {
	const table = tableExpressionRule(parser);
	return table && { kind: "table", table };
});

const nextTableRule: Rule<TablesElement> = rule(TABLES, (parser) => {
	const arrayJoin = arrayJoinRule(parser);
	if (arrayJoin) return arrayJoin;
	const hasComma = parser.type === Token.Comma;
	if (hasComma) parser.pos++;
	const join: Join | undefined = hasComma ? { strictness: "unspecified", type: "comma" } : parseJoinWords(parser);
	const table = join && tableExpressionRule(parser);
	if (!table) return undefined;
	if (join.type !== "comma" && join.type !== "cross" && !parseJoinCondition(parser, join)) return undefined;
	return { kind: "table", table, join };
});

export const tablesRule: Rule<TablesElement[]> = rule(TABLES, (parser) => {
	const elements: TablesElement[] = [];
	for (let next = firstTableRule(parser); next; next = nextTableRule(parser)) elements.push(next);
	return elements.length > 0 ? elements : undefined;
});

/** Name of a table or of a database, which some statements also take as a string. */
export { quotedTableNameRule };
