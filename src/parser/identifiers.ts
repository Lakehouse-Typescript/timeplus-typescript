import { DbError } from "../common/errors.ts";
import type {
	Asterisk,
	ColumnsMatcher,
	ColumnsTransformer,
	Expression,
	FunctionCall,
	Identifier,
	QualifiedAsterisk,
	QueryParameter,
	TableName,
} from "./ast.ts";
import { typeRule } from "./data-type.ts";
import { expressionRule, expressions, tableFunctionExpressionRule } from "./expressions.ts";
import { Token } from "./lexer.ts";
import { stringLiteral, stringRule, unquote } from "./literals.ts";
import { describe, keyword, list, type Parser, parseMany, type Rule, rule } from "./parser.ts";
import { backQuote } from "./quoting.ts";
import { lambdaRule } from "./simple-expressions.ts";

/** Names, `*`, `COLUMNS(…)`, query parameters and aliases. */

export function identifier(...parts: string[]): Identifier {
	return { kind: "identifier", parts };
}

const parameterName = describe("substitution name (identifier)");
const parameterColon = describe("colon between name and type");
const parameterTypeName = describe("substitution type (identifier)");
const parameterType = describe("substitution type");
const parameterEnd = describe("closing curly brace");

/** Reads the start of `{name:type}`; the type and the closing brace follow. */
function parseParameterName(parser: Parser, hint: boolean): string | undefined {
	if (parser.type !== Token.OpeningCurlyBrace) return undefined;
	parser.pos++;
	if (parser.type !== Token.BareWord) {
		if (hint) parser.expect(parameterName);
		return undefined;
	}
	const name = parser.text;
	parser.pos++;
	if (parser.type !== Token.Colon) {
		if (hint) parser.expect(parameterColon);
		return undefined;
	}
	parser.pos++;
	return name;
}

function parseParameterEnd(parser: Parser, hint: boolean): boolean {
	if (parser.type !== Token.ClosingCurlyBrace) {
		if (hint) parser.expect(parameterEnd);
		return false;
	}
	parser.pos++;
	return true;
}

/** `{name:type}` in an expression. */
export const parameterRule: Rule<QueryParameter> = rule("substitution", (parser, hint) => {
	const name = parseParameterName(parser, hint);
	if (name === undefined) return undefined;
	const { begin } = parser;
	if (!typeRule(parser)) {
		if (hint) parser.expect(parameterType);
		return undefined;
	}
	const type = parser.sql.slice(begin, parser.begin);
	return parseParameterEnd(parser, hint) ? { kind: "parameter", name, type } : undefined;
});

/** A word or a name in quotes; also `{name:Identifier}` if parameters are allowed. */
function parseNamePart(parser: Parser, allowParameter: boolean, hint: boolean): string | QueryParameter | undefined {
	const { type } = parser;
	if (type === Token.BareWord) {
		const name = parser.text;
		parser.pos++;
		return name;
	}
	if (type === Token.QuotedIdentifier) {
		const name = unquote(parser.text);
		if (name === "") return undefined;
		parser.pos++;
		return name;
	}
	if (!allowParameter) return undefined;
	const name = parseParameterName(parser, hint);
	if (name === undefined) return undefined;
	if (parser.type !== Token.BareWord) {
		if (hint) parser.expect(parameterTypeName);
		return undefined;
	}
	const typeName = parser.text;
	parser.pos++;
	if (typeName !== "Identifier") {
		if (hint) parser.expect(parameterTypeName);
		return undefined;
	}
	return parseParameterEnd(parser, hint) ? { kind: "parameter", name, type: typeName } : undefined;
}

/** A name of one part. */
export const nameRule = rule("identifier", (parser, hint) => parseNamePart(parser, false, hint)) as Rule<string>;

const namePartRule = rule("identifier", (parser, hint) => parseNamePart(parser, true, hint));

function toIdentifier(parts: (string | QueryParameter)[]): Identifier {
	const node: Identifier = { kind: "identifier", parts: parts.map((part) => (typeof part === "string" ? part : "")) };
	parts.forEach((part, i) => {
		if (typeof part !== "string") (node.parameters ??= {})[i] = part;
	});
	return node;
}

/** A name of one part, which can be a parameter. */
export const nameOrParameterRule: Rule<Identifier> = (parser, hint) => {
	const part = namePartRule(parser, hint);
	return part === undefined ? undefined : toIdentifier([part]);
};

/** `[]` behind the path of a json column stands for its elements that are arrays of json; gives how many there are. */
const jsonArrayRule: Rule<number> = rule("ParserArrayOfJSONIdentifierDelimiter", (parser) => {
	let level = 0;
	while (parser.tokens(Token.OpeningSquareBracket, Token.ClosingSquareBracket)) level++;
	return level > 0 ? level : undefined;
});

/** Reads the parts of `a.b.c`. Paths of json columns can also have `.:type`, `.^prefix` and `[]`. */
function parseCompoundName(parser: Parser, allowParameter: boolean): (string | QueryParameter)[] | undefined {
	const part = allowParameter ? namePartRule : nameRule;
	const parts: (string | QueryParameter)[] = [];
	let special = "";
	for (;;) {
		const start = parser.pos;
		if (parts.length > 0) {
			if (parser.tokens(Token.Dot, Token.Colon)) special = ":";
			else if (parser.tokens(Token.Dot, Token.Caret)) special = "^";
			else if (parser.token(Token.Dot)) special = "";
			else return parts;
		}
		const name = part(parser);
		if (name === undefined) {
			parser.pos = start;
			return parts.length > 0 ? parts : undefined;
		}
		if (special !== "") parts.push(special + backQuote(typeof name === "string" ? name : ""));
		else {
			const isFirst = parts.length === 0;
			parts.push(name);
			const level = isFirst ? undefined : jsonArrayRule(parser);
			if (level !== undefined) parts.push(`:\`${"array(".repeat(level)}json${")".repeat(level)}\``);
		}
	}
}

/** `table.column`. */
export const compoundNameRule: Rule<Identifier> = rule("compound identifier", (parser) => {
	const parts = parseCompoundName(parser, false);
	return parts && toIdentifier(parts);
});

/** `table.column`, where each part can be a parameter. */
export const compoundNameOrParameterRule: Rule<Identifier> = rule("compound identifier", (parser) => {
	const parts = parseCompoundName(parser, true);
	return parts && toIdentifier(parts);
});

/** A table that a statement is about. Its names can be parameters. */
export interface TableTarget {
	database?: string;
	table: string;
	parameters?: { database?: QueryParameter; table?: QueryParameter };
}

/** Reads `table` or `database.table`. With `quietDot` errors do not say that a dot could follow. */
export function parseTableTarget(parser: Parser, quietDot = false): TableTarget | undefined {
	const first = nameOrParameterRule(parser);
	if (!first) return undefined;
	const hasDatabase = quietDot ? parser.silently(() => parser.token(Token.Dot)) : parser.token(Token.Dot);
	if (!hasDatabase) return toTarget(first);
	const second = nameOrParameterRule(parser);
	if (!second) return undefined;
	const parameters: Record<number, QueryParameter> = {};
	if (first.parameters) parameters[0] = first.parameters[0]!;
	if (second.parameters) parameters[1] = second.parameters[0]!;
	return toTarget({ kind: "identifier", parts: [first.parts[0]!, second.parts[0]!], parameters });
}

/** Reads `database.table` or `table`, where names cannot be parameters. */
export function parsePlainTableName(parser: Parser, quietDot = true): TableName | undefined {
	const first = nameRule(parser);
	if (first === undefined) return undefined;
	const hasDatabase = quietDot ? parser.silently(() => parser.token(Token.Dot)) : parser.token(Token.Dot);
	if (!hasDatabase) return { table: first };
	const second = nameRule(parser);
	return second === undefined ? undefined : { database: first, table: second };
}

const UUID = keyword("UUID");

/** Reads `UUID '…'` behind the name of a table. */
export function parseUuidText(parser: Parser): string | undefined {
	const text = stringRule(parser);
	if (text === undefined) return undefined;
	const digits = text.replaceAll("-", "").toLowerCase();
	if (!/^[0-9a-f]{32}$/.test(digits)) throw new DbError("CANNOT_PARSE_UUID", `Cannot parse uuid ${text}`);
	return digits.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

const tableNameWith = (allowParameters: boolean): Rule<Identifier> =>
	rule("compound identifier", (parser) => {
		const parts = parseCompoundName(parser, allowParameters);
		if (!parts || parts.length > 2) return undefined;
		const node = toIdentifier(parts);
		if (!parser.keyword(UUID)) return node;
		const uuid = parseUuidText(parser);
		if (uuid === undefined) return undefined;
		node.uuid = uuid;
		return node;
	});

/** `database.table UUID '…'`. */
export const tableNameRule = tableNameWith(true);
/** The same where the names cannot be parameters. */
export const plainTableNameRule = tableNameWith(false);

/** The parts of a table name as a statement has them. */
export function toTarget({ parts, parameters, uuid }: Identifier): TableTarget & { uuid?: string } {
	const hasDatabase = parts.length > 1;
	const node: TableTarget & { uuid?: string } = { table: parts.at(-1)! };
	if (hasDatabase) node.database = parts[0]!;
	if (uuid !== undefined && /[^0-]/.test(uuid)) node.uuid = uuid;
	const database = hasDatabase ? parameters?.[0] : undefined;
	const table = parameters?.[parts.length - 1];
	if (database || table) node.parameters = { ...(database && { database }), ...(table && { table }) };
	return node;
}

/** Name of a table that is written as a string, such as `'topic'`. */
export const quotedTableNameRule: Rule<string> = rule("string literal table identifier", (parser) => {
	if (parser.type !== Token.StringLiteral) return undefined;
	const { text } = parser;
	const inner = text.slice(1, -1);
	let name: string | undefined;
	// Doubled quotes are not known here.
	if (!/''/.test(inner.replace(/\\./gs, ""))) {
		try {
			name = unquote(text);
		} catch {}
	}
	if (name === undefined || name === "") {
		parser.expect(describe(name === undefined ? "string literal" : "non-empty string literal"));
		return undefined;
	}
	parser.pos++;
	return name;
});

// Aliases

/** Words that cannot be an alias unless `AS` stands before them. */
const reservedWords = new Set(
	(
		"all,anti,any,array,asof,between,comma,cross,final,format,from,full,global,group,having,ilike,inner,into,join,latest,left,like," +
		"limit,not,outer,offset,on,only,order,prewhere,right,sample,semi,settings,shuffle,union,using,where,window,with,intersect,except," +
		"emit,partition,storage_settings,comment,ttl"
	).split(","),
);

const AS = keyword("AS");

function aliasRule(needsAs: boolean): Rule<string> {
	return rule("alias", (parser) => {
		const hasAs = parser.keyword(AS);
		if (needsAs && !hasAs) return undefined;
		const name = nameRule(parser);
		if (name === undefined) return undefined;
		const lower = name.toLowerCase();
		if (!hasAs && reservedWords.has(lower)) return undefined;
		if (lower === "window_start" || lower === "window_end") {
			throw new DbError(
				"SYNTAX_ERROR",
				`The identifier name '${name}' is reserved and cannot be used as an alias. Please choose a different name.`,
			);
		}
		return name;
	});
}

/** `AS name`. */
export const aliasWithAsRule = aliasRule(true);
/** `AS name` or just a name that is not a reserved word. */
export const aliasWithoutAsRule = aliasRule(false);

/** Tells if a name can be given to an expression; it cannot for `*` and the like. */
export function canHaveAlias(node: Expression): boolean {
	return (
		node.kind === "identifier" ||
		node.kind === "function" ||
		node.kind === "literal" ||
		node.kind === "subquery" ||
		node.kind === "parameter"
	);
}

const noAliasHere = describe("alias cannot be here");

/** `SELECT a, FROM t` has one comma too many; it is not a column `FROM` with the name `t`. */
export const isNamedFrom = (node: { kind: string; parts?: string[] }): boolean =>
	node.kind === "identifier" && node.parts!.join(".").toLowerCase() === "from";

/** An expression with a name behind it, for which `AS` can be left out or not. */
function withOptionalAlias(element: (parser: Parser) => Expression | undefined, needsAs: boolean): Rule<Expression> {
	const inner: Rule<Expression> = rule("element of expression with optional alias", (parser, hint) => {
		const node = element(parser);
		if (!node) return undefined;
		const alias = (needsAs || isNamedFrom(node) ? aliasWithAsRule : aliasWithoutAsRule)(parser, false);
		if (alias === undefined) return node;
		if (!canHaveAlias(node)) {
			if (hint) parser.expect(noAliasHere);
			return undefined;
		}
		node.alias = alias;
		return node;
	});
	return rule("expression with optional alias", (parser) => inner(parser));
}

/** An expression behind which `AS name` can follow. */
export const aliasedExpression = withOptionalAlias((parser) => expressionRule(parser), true);
/** An expression behind which `AS name` or `name` can follow. */
export const looselyAliasedExpression = withOptionalAlias((parser) => expressionRule(parser), false);
/** The same for arguments of table functions. */
export const aliasedTableArgument = withOptionalAlias((parser) => tableFunctionExpressionRule(parser), true);

// `*` and COLUMNS

const APPLY = keyword("APPLY");
const EXCEPT = keyword("EXCEPT");
const REPLACE = keyword("REPLACE");
const STRICT = keyword("STRICT");

function syntaxError(message: string): never {
	throw new DbError("SYNTAX_ERROR", message);
}

/** The name and the body of `x -> …` in `APPLY`. */
function lambdaOfApply(lambda: FunctionCall): { parameter: string; body: Expression } {
	const [parameters, body] = lambda.args;
	if (!body || lambda.args.length !== 2) syntaxError("lambda requires two arguments");
	if (parameters?.kind !== "function" || parameters.name !== "tuple_cast") syntaxError("First argument of lambda must be a tuple");
	if (parameters.args.length !== 1) syntaxError("APPLY column transformer can only accept lambda with one argument");
	const [parameter] = parameters.args;
	if (parameter?.kind !== "identifier") syntaxError("lambda argument declarations must be identifiers");
	return { parameter: parameter.parts.join("."), body };
}

/** `APPLY(f)`, `APPLY f(parameters)`, `APPLY(x -> …)`, with brackets also a prefix for the names: `APPLY(f, 'p_')`. */
function parseApply(parser: Parser): ColumnsTransformer | undefined {
	const hasBrackets = parser.type === Token.OpeningRoundBracket;
	if (hasBrackets) parser.pos++;
	const start = parser.pos;
	const lambda = lambdaRule(parser);
	let result: Extract<ColumnsTransformer, { kind: "apply" | "apply_lambda" }>;
	if (lambda?.kind === "function" && lambda.name === "lambda") result = { kind: "apply_lambda", ...lambdaOfApply(lambda) };
	else {
		if (lambda) parser.pos = start;
		const functionName = nameRule(parser);
		if (functionName === undefined) return undefined;
		result = { kind: "apply", functionName };
		if (parser.type === Token.OpeningRoundBracket) {
			parser.pos++;
			const parameters = expressions(parser);
			if (!parameters || parser.type !== Token.ClosingRoundBracket) return undefined;
			parser.pos++;
			result.parameters = parameters;
		}
	}
	if (!hasBrackets) return result;
	if (parser.type === Token.Comma) {
		parser.pos++;
		const prefix = stringRule(parser);
		if (prefix === undefined) return undefined;
		result.prefix = prefix;
	}
	if (parser.type !== Token.ClosingRoundBracket) return undefined;
	parser.pos++;
	return result;
}

/** Reads one element, or several in brackets. */
function parseOneOrMany<T>(parser: Parser, element: (parser: Parser) => T | undefined): T[] | undefined {
	if (parser.type !== Token.OpeningRoundBracket) {
		const start = parser.pos;
		const one = element(parser);
		if (one === undefined) parser.pos = start;
		return one === undefined ? undefined : [one];
	}
	parser.pos++;
	return parseMany(parser, element, undefined, false);
}

function parseReplacement(parser: Parser): { name: string; expression: Expression } | undefined {
	const expression = expressionRule(parser);
	if (!expression || !parser.keyword(AS)) return undefined;
	const name = nameRule(parser);
	return name === undefined ? undefined : { name, expression };
}

function parseTransformer(parser: Parser, onlyExcept: boolean): ColumnsTransformer | undefined {
	if (!onlyExcept && parser.keyword(APPLY)) return parseApply(parser);
	const isExcept = parser.keyword(EXCEPT);
	if (!isExcept && (onlyExcept || !parser.keyword(REPLACE))) return undefined;
	const strict = parser.keyword(STRICT);
	const hasBrackets = parser.type === Token.OpeningRoundBracket;
	let result: ColumnsTransformer;
	if (isExcept) {
		const names = parseOneOrMany(parser, nameOrParameterRule);
		const pattern = names ? undefined : stringRule(parser);
		if (!names && pattern === undefined) return undefined;
		result = { kind: "except", strict };
		if (pattern !== undefined) result.pattern = pattern;
		else {
			result.names = names!.map((name) => name.parts[0]!);
			if (names!.some((name) => name.parameters)) result.parameters = names!.map((name) => name.parameters?.[0]);
		}
	} else {
		const replacements = parseOneOrMany(parser, parseReplacement);
		if (!replacements) return undefined;
		result = { kind: "replace", strict, replacements };
	}
	if (hasBrackets) {
		if (parser.type !== Token.ClosingRoundBracket) return undefined;
		parser.pos++;
	}
	return result;
}
const transformerRule: Rule<ColumnsTransformer> = rule("COLUMNS transformers", (parser) => parseTransformer(parser, false));
const onlyExceptRule: Rule<ColumnsTransformer> = rule("COLUMNS transformers", (parser) => parseTransformer(parser, true));

function parseTransformers(parser: Parser, node: Asterisk | QualifiedAsterisk | ColumnsMatcher, onlyExcept = false): void {
	const next = onlyExcept ? onlyExceptRule : transformerRule;
	for (let found = next(parser); found; found = next(parser)) (node.transformers ??= []).push(found);
}

function parseAsterisk(parser: Parser, onlyExcept: boolean): Asterisk | undefined {
	if (parser.type !== Token.Asterisk) return undefined;
	parser.pos++;
	const node: Asterisk = { kind: "asterisk" };
	parseTransformers(parser, node, onlyExcept);
	return node;
}
export const asteriskRule: Rule<Asterisk> = rule("asterisk", (parser) => parseAsterisk(parser, false));
const asteriskExceptRule: Rule<Asterisk> = rule("asterisk", (parser) => parseAsterisk(parser, true));

/** Splits the parameters off the parts of a name. */
function setQualifier(node: QualifiedAsterisk | ColumnsMatcher, name: Identifier): void {
	node.qualifier = name.parts;
	if (name.parameters) node.qualifierParameters = name.parameters;
}

export const qualifiedAsteriskRule: Rule<QualifiedAsterisk> = rule("qualified asterisk", (parser) => {
	const name = compoundNameOrParameterRule(parser);
	if (!name || parser.type !== Token.Dot) return undefined;
	parser.pos++;
	if (parser.type !== Token.Asterisk) return undefined;
	parser.pos++;
	const node: QualifiedAsterisk = { kind: "qualified_asterisk", qualifier: [] };
	setQualifier(node, name);
	parseTransformers(parser, node);
	return node;
});

const columnNames = list((parser) => compoundNameOrParameterRule(parser), undefined, false);

/** What stands behind the word `COLUMNS`. */
function parseColumnsBody(parser: Parser, onlyExcept = false): ColumnsMatcher | undefined {
	if (parser.type !== Token.OpeningRoundBracket) return undefined;
	parser.pos++;
	const node: ColumnsMatcher = { kind: "columns" };
	const names = columnNames(parser);
	if (names) node.list = names;
	else {
		const pattern = stringRule(parser);
		if (pattern === undefined) return undefined;
		node.pattern = pattern;
	}
	if (parser.type !== Token.ClosingRoundBracket) return undefined;
	parser.pos++;
	parseTransformers(parser, node, onlyExcept);
	return node;
}

const COLUMNS = keyword("COLUMNS");

export const columnsRule: Rule<ColumnsMatcher> = rule("COLUMNS matcher", (parser) =>
	parser.keyword(COLUMNS) ? parseColumnsBody(parser) : undefined,
);
const columnsExceptRule: Rule<ColumnsMatcher> = rule("COLUMNS matcher", (parser) =>
	parser.keyword(COLUMNS) ? parseColumnsBody(parser, true) : undefined,
);

/** An element of `DEDUPLICATE BY`: columns can only be left out there. */
export const deduplicateColumnRule: Rule<Expression> = rule(
	"column specification for OPTIMIZE ... DEDUPLICATE BY",
	(parser): Expression | undefined => {
		const all = columnsExceptRule(parser) ?? asteriskExceptRule(parser);
		if (all) return all;
		const name = nameRule(parser);
		return name === undefined ? undefined : identifier(name);
	},
);

/** `table.COLUMNS(…)`; here the word has to be in upper case. */
export const qualifiedColumnsRule: Rule<ColumnsMatcher> = rule("qualified COLUMNS matcher", (parser) => {
	const name = compoundNameOrParameterRule(parser);
	if (!name || name.parts.length === 1 || name.parts.at(-1) !== "COLUMNS") return undefined;
	name.parts.pop();
	const node = parseColumnsBody(parser);
	if (node) setQualifier(node, name);
	return node;
});

// Variables of MySQL

const variableName = describe("variable name");

/** `@@name` and `@@session.name`. */
export const globalVariableRule: Rule<FunctionCall> = rule("MySQL-style global variable", (parser, hint) => {
	if (parser.type !== Token.DoubleAt) return undefined;
	parser.pos++;
	let name = "";
	for (let part = 0; part < 2; part++) {
		if (parser.type !== Token.BareWord) {
			if (hint) parser.expect(variableName);
			return undefined;
		}
		name = parser.text;
		parser.pos++;
		if (parser.type !== Token.Dot || part === 1) break;
		parser.pos++;
	}
	return { kind: "function", name: "global_variable", args: [stringLiteral(name)], alias: `@@${name}` };
});
