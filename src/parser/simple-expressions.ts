import { DbError } from "../common/errors.ts";
import type { Expression, FunctionCall, SelectUnion } from "./ast.ts";
import { typeRule } from "./data-type.ts";
import { castTo, expressionRule, expressions, isUnquotedDate, makeBetween, subqueryRule, tableFunctionExpressions } from "./expressions.ts";
import {
	aliasedExpression,
	aliasedTableArgument,
	asteriskRule,
	columnsRule,
	compoundNameOrParameterRule,
	globalVariableRule,
	identifier,
	nameRule,
	parameterRule,
	qualifiedAsteriskRule,
} from "./identifiers.ts";
import { call, extractFunctionName, intervalCall, parseIntervalKind, shortIntervalRule } from "./intervals.ts";
import { Token } from "./lexer.ts";
import {
	arrayOfLiteralsRule,
	literal,
	literalRule,
	numberRule,
	stringLiteral,
	stringRule,
	tupleOfLiteralsRule,
	unquote,
	unsignedIntegerRule,
} from "./literals.ts";
import { describe, type Keyword, keyword, list, Parser, type Rule, rule } from "./parser.ts";
import { rewriteQuantifier } from "./quantifiers.ts";
import { backQuote } from "./quoting.ts";
import { selectUnionRule } from "./select.ts";
import { parseFilterAndOver } from "./windows.ts";

/**
 * Rules for expressions where each operator is a rule on top of the one that binds closer.
 * They read the conditions of joins, the bodies of SQL functions, intervals of `EMIT` and arguments of engines.
 * All other expressions are read by `expressions.ts`; the two differ in details, such as the functions they call.
 */

// Operators

/** A word, or a token given by its text. */
type Sign = Keyword | string;

const sign = (text: string): Sign => (/^\w/.test(text) ? keyword(text) : text);

function parseSign(parser: Parser, operator: Sign): boolean {
	if (typeof operator !== "string") return parser.keyword(operator);
	if (parser.text !== operator) return false;
	parser.pos++;
	return true;
}

type Operators = readonly (readonly [Sign, string])[];

const operators = (table: Readonly<Record<string, string>>): Operators =>
	Object.entries(table).map(([text, functionName]) => [sign(text), functionName]);

const ANY = keyword("ANY");
const ALL = keyword("ALL");
const IN_PARTITION = keyword("IN PARTITION");

interface BinaryOptions {
	/** What stands to the right, if not the same as to the left. */
	right?: Rule<Expression>;
	/** For comparisons: `= ANY (SELECT …)` is allowed and `IN PARTITION` is no operator. */
	isComparison?: boolean;
}

export function binaryOperators(table: Operators, left: Rule<Expression>, { right = left, isComparison = false }: BinaryOptions = {}) {
	return rule<Expression>("list, delimited by binary operators", (parser) => {
		const { depth } = parser;
		let node = left(parser, false);
		if (!node) return undefined;
		for (;;) {
			if (isComparison && parser.silently(() => parser.peekKeyword(IN_PARTITION))) break;
			const operator = table.find(([text]) => parseSign(parser, text));
			if (!operator) break;
			const quantifier = !isComparison ? undefined : parser.keyword(ANY) ? "any" : parser.keyword(ALL) ? "all" : undefined;
			const operand = quantifier ? subqueryRule(parser) : right(parser);
			if (!operand) return undefined;
			const next: FunctionCall = call(operator[1], node, operand);
			if (quantifier && !rewriteQuantifier(next, quantifier)) return undefined;
			if (operator[0] === "[") {
				if (parser.type !== Token.ClosingSquareBracket) return undefined;
				parser.pos++;
			}
			parser.enter();
			node = next;
		}
		parser.depth = depth;
		return node;
	});
}

/** `a AND b AND c` is one call. */
function chainOperator(infix: string, functionName: string, element: Rule<Expression>): Rule<Expression> {
	const operator = sign(infix);
	return rule("list, delimited by operator of variable arity", (parser) => {
		let node = element(parser);
		if (!node) return undefined;
		let chain: FunctionCall | undefined;
		while (parseSign(parser, operator)) {
			if (!chain) node = chain = call(functionName, node);
			const next = element(parser);
			if (!next) return undefined;
			chain.args.push(next);
		}
		return node;
	});
}

function prefixOperators(table: Operators, element: Rule<Expression>): Rule<Expression> {
	return rule("expression with prefix unary operator", (parser) => {
		const operator = table.find(([text]) => parseSign(parser, text));
		let count = operator ? 1 : 0;
		// Only NOT can be repeated.
		if (operator && typeof operator[0] !== "string") while (table.some(([text]) => parseSign(parser, text))) count++;
		let node = element(parser);
		for (; node && count > 0; count--) node = call(operator![1], node);
		return node;
	});
}

/** A rule that only gives another one its name in error messages. */
const named = (name: string, inner: Rule<Expression>): Rule<Expression> => rule(name, (parser) => inner(parser));

// Calls

const FROM = keyword("FROM");
const FOR = keyword("FOR");
const AS = keyword("AS");
const BOTH = keyword("BOTH");
const LEADING = keyword("LEADING");
const TRAILING = keyword("TRAILING");
const DISTINCT = keyword("DISTINCT");

/** Reads arguments behind which nothing special stands. */
function plainCall(parser: Parser, name: string): FunctionCall | undefined {
	const args = expressions(parser);
	return args && { kind: "function", name, args };
}

function parseComma(parser: Parser): boolean {
	if (parser.type !== Token.Comma) return false;
	parser.pos++;
	return true;
}

/** `CAST(x AS type)` and `CAST(x, 'type')` */
function parseCast(parser: Parser): FunctionCall | undefined {
	const value = expressionRule(parser);
	if (!value) return undefined;
	if (parser.keyword(AS)) {
		const type = typeRule(parser);
		return type && castTo(value, type);
	}
	if (!parser.token(Token.Comma, false)) return undefined;
	const type = expressionRule(parser);
	return type && call("cast", value, type);
}

/** `SUBSTRING(x FROM 1 FOR 2)` and `substring(x, 1, 2)` */
function parseSubstring(parser: Parser): FunctionCall | undefined {
	const value = expressionRule(parser);
	if (!value || !(parseComma(parser) || parser.keyword(FROM))) return undefined;
	const start = expressionRule(parser);
	if (!start) return undefined;
	if (parser.type === Token.ClosingRoundBracket) return call("substring", value, start);
	if (!(parseComma(parser) || parser.keyword(FOR))) return undefined;
	const length = expressionRule(parser);
	return length && call("substring", value, start, length);
}

/** `TRIM(BOTH 'x' FROM y)`, `TRIM(y)`, `LTRIM(y)`, … */
function parseTrim(parser: Parser, side: "left" | "right" | "both"): FunctionCall | undefined {
	let given: typeof side | undefined;
	if (side === "both") {
		if (parser.keyword(BOTH)) given = "both";
		else if (parser.keyword(LEADING)) given = "left";
		else if (parser.keyword(TRAILING)) given = "right";
	}
	let removed: Expression | undefined;
	if (given) {
		const characters = expressionRule(parser);
		if (!characters || !parser.keyword(FROM)) return undefined;
		removed = call("regexp_quote_meta", characters);
	}
	const value = expressionRule(parser);
	if (!value) return undefined;
	if (!removed) return call(`trim_${side}`, value);
	const start = [stringLiteral("^["), removed];
	const end = [removed, stringLiteral("]*$")];
	const pattern =
		given === "both"
			? call("concat", ...start, stringLiteral("]*|["), ...end)
			: given === "left"
				? call("concat", ...start, stringLiteral("]*"))
				: call("concat", stringLiteral("["), ...end);
	return call(given === "both" ? "replace_regex" : "replace_regexp_one", value, pattern, stringLiteral(""));
}

/** `EXTRACT(YEAR FROM x)` and the function `extract` */
function parseExtract(parser: Parser): FunctionCall | undefined {
	const unit = parseIntervalKind(parser);
	if (!unit) return plainCall(parser, "extract");
	if (!parser.keyword(FROM)) return undefined;
	const value = expressionRule(parser);
	return value && call(extractFunctionName(unit), value);
}

/** `POSITION(x IN y)` and the function `position` */
function parsePosition(parser: Parser): FunctionCall | undefined {
	const node = plainCall(parser, "position");
	const [first] = node?.args ?? [];
	if (node?.args.length === 1 && first?.kind === "function" && first.name === "in" && first.args.length === 2) {
		return call("position", first.args[1]!, first.args[0]!);
	}
	return node;
}

/** `DATE_ADD(DAY, 1, x)` and `date_add(x, INTERVAL 1 DAY)` */
function parseDateAdd(parser: Parser, functionName: "plus" | "minus"): FunctionCall | undefined {
	const unit = parseIntervalKind(parser);
	if (!unit) return plainCall(parser, functionName);
	if (!parseComma(parser)) return undefined;
	const offset = expressionRule(parser);
	if (!offset || !parseComma(parser)) return undefined;
	const time = expressionRule(parser);
	return time && call(functionName, time, call(`to_interval_${unit}`, offset));
}

/** `DATE_DIFF(DAY, x, y)` and `date_diff('day', x, y)` */
function parseDateDiff(parser: Parser): FunctionCall | undefined {
	const unit = parseIntervalKind(parser);
	if (!unit) return plainCall(parser, "date_diff");
	if (!parseComma(parser)) return undefined;
	const start = expressionRule(parser);
	if (!start || !parseComma(parser)) return undefined;
	const end = expressionRule(parser);
	return end && call("date_diff", stringLiteral(unit), start, end);
}

function parseExists(parser: Parser): FunctionCall | undefined {
	const query = selectUnionRule(parser);
	return query && call("exists", { kind: "subquery", query });
}

const specialCalls: Readonly<Record<string, (parser: Parser) => FunctionCall | undefined>> = {
	cast: parseCast,
	extract: parseExtract,
	substring: parseSubstring,
	position: parsePosition,
	exists: parseExists,
	trim: (parser) => parseTrim(parser, "both"),
	ltrim: (parser) => parseTrim(parser, "left"),
	rtrim: (parser) => parseTrim(parser, "right"),
	date_add: (parser) => parseDateAdd(parser, "plus"),
	timestamp_add: (parser) => parseDateAdd(parser, "plus"),
	date_sub: (parser) => parseDateAdd(parser, "minus"),
	timestamp_sub: (parser) => parseDateAdd(parser, "minus"),
	date_diff: parseDateDiff,
	timestamp_diff: parseDateDiff,
	grouping: (parser) => plainCall(parser, "grouping"),
};

/**
 * Reads `ALL` and `DISTINCT` in front of arguments. `f(ALL)` and `f(DISTINCT, x)` are columns with these names.
 * Gives `undefined` if both are there, which is wrong.
 */
export function parseAllOrDistinct(parser: Parser, all: Keyword, distinct: Keyword): "all" | "distinct" | "none" | undefined {
	const start = parser.pos;
	const notes = parser.notes();
	let hasAll = parser.keyword(all);
	const hasDistinct = parser.keyword(distinct);
	if (!hasAll) hasAll = parser.keyword(all);
	if (hasAll && hasDistinct) return undefined;
	if (!hasAll && !hasDistinct) return "none";
	if (parser.type === Token.Comma || parser.type === Token.ClosingRoundBracket) {
		parser.pos = start;
		parser.setNotes(notes);
		return "none";
	}
	return hasAll ? "all" : "distinct";
}

const rangeBounds = list((parser) => expressionRule(parser));

const sessionArgumentRule: Rule<Expression> = rule("session boundary expression", (parser, hint) => {
	const start = parser.pos;
	const { type } = parser;
	if (type === Token.OpeningSquareBracket || type === Token.OpeningRoundBracket) {
		parser.pos++;
		const bounds = rangeBounds(parser, hint);
		const end = parser.type;
		if (bounds?.length === 2 && (end === Token.ClosingSquareBracket || end === Token.ClosingRoundBracket)) {
			parser.pos++;
			return {
				kind: "session_range",
				start: bounds[0]!,
				end: bounds[1]!,
				includeStart: type === Token.OpeningSquareBracket,
				includeEnd: end === Token.ClosingSquareBracket,
			};
		}
	}
	parser.pos = start;
	return aliasedTableArgument(parser, hint);
});

const sessionArguments = list((parser) => sessionArgumentRule(parser));

const VIEW = keyword("VIEW");

const viewRule: Rule<FunctionCall> = rule("function", (parser) => {
	if (!parser.keyword(VIEW) || parser.type !== Token.OpeningRoundBracket) return undefined;
	parser.pos++;
	const query = parseViewQuery(parser);
	if (!query || parser.type !== Token.ClosingRoundBracket) return undefined;
	parser.pos++;
	return call("view", query);
});

/** The query of `view(SELECT …)`. With brackets of its own it is a subquery, and that is no view. */
export function parseViewQuery(parser: Parser): SelectUnion | undefined {
	const isSubquery = parser.type === Token.OpeningRoundBracket;
	const query = selectUnionRule(parser);
	return query && !(isSubquery && query.queries.length === 1) ? query : undefined;
}

const FILTER = keyword("FILTER");
const OVER = keyword("OVER");

function functionRule(isTableFunction: boolean, allowParameters = true): Rule<FunctionCall> {
	return rule("function", (parser) => {
		const view = isTableFunction ? viewRule(parser) : undefined;
		if (view) return view;
		const id = compoundNameOrParameterRule(parser);
		if (!id || parser.type !== Token.OpeningRoundBracket) return undefined;
		parser.pos++;
		const written = id.parameters ? "" : id.parts.join(".");
		const name = parser.functionName(written);
		const lower = written.toLowerCase();
		if (Object.hasOwn(specialCalls, lower)) {
			const special = specialCalls[lower]!(parser);
			return special && parser.silently(() => parser.token(Token.ClosingRoundBracket)) ? special : undefined;
		}
		const parseArguments = isTableFunction ? tableFunctionExpressions : expressions;
		let modifier = parseAllOrDistinct(parser, ALL, DISTINCT);
		if (!modifier) return undefined;
		const { begin } = parser;
		let args = isTableFunction && name === "session" ? sessionArguments(parser) : parseArguments(parser);
		if (!args) return undefined;
		const text = parser.sql.slice(begin, parser.begin);
		if (parser.type !== Token.ClosingRoundBracket) return undefined;
		parser.pos++;
		if (name === "to_date" && isUnquotedDate(text)) {
			throw new DbError("SYNTAX_ERROR", `Argument of function to_date is unquoted: to_date(${text}), must be: to_date('${text}')`);
		}
		let parameters: Expression[] | undefined;
		if (parser.options.clickhouseCompatible && allowParameters && parser.type === Token.OpeningRoundBracket) {
			parser.pos++;
			if (modifier === "distinct") return undefined;
			parameters = args;
			modifier = parseAllOrDistinct(parser, ALL, DISTINCT);
			args = modifier && parseArguments(parser);
			if (!modifier || !args || parser.type !== Token.ClosingRoundBracket) return undefined;
			parser.pos++;
		}
		const node: FunctionCall = { kind: "function", name: modifier === "distinct" ? `${name}_distinct` : name, args };
		if (parameters) node.parameters = parameters;
		if (id.parts.length > 1) node.compoundName = true;
		return parseFilterAndOver(parser, node, FILTER, OVER) ? node : undefined;
	});
}

/** A call, where the arguments are read by the rules in `expressions.ts`. */
export const callRule = functionRule(false);
/** A call of a table function: settings, `view(SELECT …)` and ranges can be arguments. */
export const tableFunctionRule = functionRule(true);
const callWithoutParametersRule = functionRule(false, false);

/** A name with or without arguments. */
export const callOrNameRule: Rule<FunctionCall> = rule("expression with optional parameters", (parser) => {
	const node = callWithoutParametersRule(parser);
	if (node) return node;
	const name = nameRule(parser);
	return name === undefined ? undefined : { ...call(name), noBrackets: true };
});

// Elements of expressions

/** Reads `value::type` where the value is a constant, which becomes the text of the constant. */
export const castOperatorRule: Rule<FunctionCall> = rule("CAST operator", (parser) => {
	const { type, begin } = parser;
	let end = parser.end;
	if (type === Token.Minus) {
		parser.pos++;
		if (parser.type !== Token.Number) return undefined;
		end = parser.end;
		parser.pos++;
	} else if (type === Token.Number || type === Token.StringLiteral) parser.pos++;
	else if (type === Token.OpeningSquareBracket || type === Token.OpeningRoundBracket) {
		const collectionEnd = skipCollection(parser);
		if (collectionEnd === undefined) return undefined;
		end = collectionEnd;
	} else return undefined;
	if (!parser.token(Token.DoubleColon, false)) return undefined;
	const target = typeRule(parser);
	if (!target) return undefined;
	const text = parser.sql.slice(begin, end);
	return castTo({ ...stringLiteral(type === Token.StringLiteral ? unquote(text) : text), beforeCast: true }, target);
});

const OPENING = [Token.OpeningSquareBracket, Token.OpeningRoundBracket];

/** What cannot stand in front of a token in an array or a tuple of constants. */
const wrongBefore = new Map([
	[Token.ClosingSquareBracket, [Token.Comma, Token.OpeningRoundBracket, Token.Minus]],
	[Token.ClosingRoundBracket, [Token.Comma, Token.OpeningSquareBracket, Token.Minus]],
	[Token.Comma, [...OPENING, Token.Comma, Token.Minus]],
]);

/** What has to stand in front of a token in an array or a tuple of constants. */
const neededBefore = new Map([
	...[...OPENING, Token.StringLiteral, Token.Minus].map((type) => [type, [...OPENING, Token.Comma]] as const),
	[Token.Number, [...OPENING, Token.Comma, Token.Minus]],
]);

/** Goes past an array or a tuple of constants and gives the place where it ends. */
function skipCollection(parser: Parser): number | undefined {
	const open: number[] = [];
	let last = Token.OpeningSquareBracket;
	let end = parser.end;
	for (; parser.isValid(); parser.pos++) {
		const { type } = parser;
		if (neededBefore.has(type)) {
			if (OPENING.includes(type)) open.push(type);
			if (!neededBefore.get(type)!.includes(last)) return undefined;
		} else if (wrongBefore.has(type)) {
			if (wrongBefore.get(type)!.includes(last)) return undefined;
			if (type !== Token.Comma) {
				if (open.pop() !== type - 1) return undefined;
			} else if (open.length === 0) break;
		} else break;
		end = parser.end;
		last = type;
	}
	return open.length > 0 ? undefined : end;
}

const nonEmptyBrackets = describe("non-empty parenthesized list of expressions");

const bracketsRule: Rule<Expression> = rule("parenthesized expression", (parser, hint) => {
	if (parser.type !== Token.OpeningRoundBracket) return undefined;
	parser.pos++;
	const elements = expressions(parser);
	if (!elements) return undefined;
	const hasComma = parseComma(parser);
	if (parser.type !== Token.ClosingRoundBracket) return undefined;
	parser.pos++;
	const [first] = elements;
	if (!first) {
		if (hint) parser.expect(nonEmptyBrackets);
		return undefined;
	}
	const isTuple = first.kind === "literal" && first.value.type === "tuple";
	return elements.length === 1 && !hasComma && !isTuple ? first : { kind: "function", name: "tuple_cast", args: elements };
});

const arrayRule: Rule<Expression> = rule("array_cast", (parser) => {
	if (parser.type !== Token.OpeningSquareBracket) return undefined;
	parser.pos++;
	const elements = expressions(parser);
	if (!elements || parser.type !== Token.ClosingSquareBracket) return undefined;
	parser.pos++;
	return { kind: "function", name: "array_cast", args: elements };
});

const CASE = keyword("CASE");
const WHEN = keyword("WHEN");
const THEN = keyword("THEN");
const ELSE = keyword("ELSE");
const END = keyword("END");

const caseRule: Rule<Expression> = rule("case", (parser) => {
	if (!parser.keyword(CASE)) return undefined;
	const args: Expression[] = [];
	const parseInto = (): boolean => {
		const node = aliasedExpression(parser);
		if (node) args.push(node);
		return node !== undefined;
	};
	const hasSubject = !parser.peekKeyword(WHEN);
	if (hasSubject && !parseInto()) return undefined;
	const start = args.length;
	while (parser.keyword(WHEN)) if (!parseInto() || !parser.keyword(THEN) || !parseInto()) return undefined;
	if (args.length === start) return undefined;
	if (!parser.keyword(ELSE)) args.push(literal({ type: "null" }));
	else if (!parseInto()) return undefined;
	return parser.keyword(END) ? { kind: "function", name: hasSubject ? "case_with_expression" : "multi_if", args } : undefined;
});

const elementRule: Rule<Expression> = rule<Expression>(
	"element of expression",
	(parser) =>
		subqueryRule(parser) ??
		castOperatorRule(parser) ??
		tupleOfLiteralsRule(parser) ??
		bracketsRule(parser) ??
		arrayOfLiteralsRule(parser) ??
		arrayRule(parser) ??
		literalRule(parser) ??
		caseRule(parser) ??
		// COLUMNS(…) could be read as a call too.
		columnsRule(parser) ??
		callRule(parser) ??
		qualifiedAsteriskRule(parser) ??
		asteriskRule(parser) ??
		compoundNameOrParameterRule(parser) ??
		parameterRule(parser) ??
		globalVariableRule(parser),
);

const pathNames = list(
	(parser) => nameRule(parser),
	(parser) => parser.token(Token.Dot, false),
	false,
);

/** The path that was read last; tells an operator from a call of `json_value` that was written as such. */
let lastJsonPath: Expression | undefined;

/** The path behind the colon of `column:a.b`, as the text `$.a.b` that json functions take. */
export const jsonPathRule: Rule<Expression> = rule("json element name", (parser) => {
	const names = pathNames(parser);
	lastJsonPath = names && stringLiteral(["$", ...names.map(backQuote)].join("."));
	return lastJsonPath;
});

const jsonOperators = binaryOperators([[":", "json_value"]], elementRule, { right: jsonPathRule });

/** `column:a.b` */
const jsonElementRule: Rule<Expression> = rule("json element expression", (parser) => {
	const start = parser.pos;
	// The colon of `condition ? a : b` belongs to the condition.
	if (start > 0 && parser.tokenAt(start - 1).type === Token.QuestionMark) return undefined;
	const node = jsonOperators(parser);
	if (node?.kind !== "function" || !lastJsonPath || node.args[1] !== lastJsonPath) return undefined;
	node.codeName = (node.codeName ?? "") + parser.textSince(start);
	return node;
});

const castRule: Rule<Expression> = rule("CAST expression", (parser) => {
	const value = jsonElementRule(parser) ?? elementRule(parser);
	if (!value) return undefined;
	if (!parser.token(Token.DoubleColon, false)) return value;
	const type = typeRule(parser);
	return type ? castTo(value, type) : value;
});

// From here on each rule is built on the one before

const arrayElementRule = named(
	"array element expression",
	binaryOperators(operators({ "[": "array_element" }), castRule, { right: (parser, hint) => aliasedExpression(parser, hint) }),
);

const elementNumberRule: Rule<Expression> = (parser, hint) => {
	const value = unsignedIntegerRule(parser, hint);
	return value === undefined ? undefined : literal({ type: "uint64", value });
};

const tupleElementRule = named(
	"tuple element expression",
	binaryOperators(operators({ ".": "tuple_element" }), arrayElementRule, { right: elementNumberRule }),
);

const signRule = prefixOperators(operators({ "-": "negate", NOT: "not" }), tupleElementRule);

const unaryRule: Rule<Expression> = rule(
	"unary expression",
	(parser) => (parser.type === Token.Minus ? (castOperatorRule(parser) ?? literalRule(parser)) : undefined) ?? signRule(parser),
);

const multiplicativeRule = named(
	"multiplicative expression",
	binaryOperators(operators({ "*": "multiply", "/": "divide", "%": "modulo", MOD: "modulo", DIV: "int_div" }), unaryRule),
);

/** `DATE '2020-01-01'` */
function prefixedString(name: string, word: Keyword, functionName: string, next: Rule<Expression>): Rule<Expression> {
	return rule(name, (parser) => {
		const start = parser.pos;
		if (!parser.keyword(word)) return next(parser);
		const text = stringRule(parser);
		if (text !== undefined) return call(functionName, stringLiteral(text));
		parser.pos = start;
		return next(parser);
	});
}

const dateRule = prefixedString("DATE operator expression", keyword("DATE"), "to_date", multiplicativeRule);
const timestampRule = prefixedString("TIMESTAMP operator expression", keyword("TIMESTAMP"), "to_date_time", dateRule);

const INTERVAL = keyword("INTERVAL");

function parseInterval(parser: Parser): Expression | undefined {
	const start = parser.pos;
	const notes = parser.notes();
	const text = stringRule(parser);
	if (text !== undefined) {
		// INTERVAL '1 day'
		const inner = new Parser(text, 0, { maxDepth: 0 });
		const value = numberRule(inner);
		if (!value) return undefined;
		if (inner.isValid()) {
			const unit = parseIntervalKind(inner);
			return unit && intervalCall(unit, value);
		}
		parser.pos = start;
		parser.setNotes(notes);
	}
	const value = aliasedExpression(parser);
	const unit = value && parseIntervalKind(parser);
	return unit && intervalCall(unit, value);
}

/** `INTERVAL 5 SECOND`, `5s` or an expression that gives an interval. */
export const intervalRule: Rule<Expression> = rule("INTERVAL operator expression", (parser) => {
	const short = shortIntervalRule(parser);
	if (short) return short;
	const start = parser.pos;
	if (!parser.keyword(INTERVAL)) return timestampRule(parser);
	const interval = parseInterval(parser);
	if (interval) return interval;
	parser.pos = start;
	return timestampRule(parser);
});

const additiveRule = named("additive expression", binaryOperators(operators({ "+": "plus", "-": "minus" }), intervalRule));
const concatenationRule = named("string concatenation expression", chainOperator("||", "concat", additiveRule));

const NOT = keyword("NOT");
const BETWEEN = keyword("BETWEEN");
const AND = keyword("AND");

const betweenRule: Rule<Expression> = rule("BETWEEN expression", (parser) => {
	const subject = concatenationRule(parser);
	if (!subject) return undefined;
	const negative = parser.keyword(NOT);
	if (!parser.keyword(BETWEEN)) {
		if (negative) parser.pos--;
		return subject;
	}
	const low = concatenationRule(parser);
	if (!low || !parser.keyword(AND)) return undefined;
	const high = concatenationRule(parser);
	return high && makeBetween(negative, subject, low, high);
});

const comparisonRule = named(
	"comparison expression",
	binaryOperators(
		operators({
			"==": "equals",
			"!=": "not_equals",
			"<>": "not_equals",
			"<=": "less_or_equals",
			">=": "greater_or_equals",
			"<": "less",
			">": "greater",
			"=": "equals",
			LIKE: "like",
			ILIKE: "ilike",
			"NOT LIKE": "not_like",
			"NOT ILIKE": "not_ilike",
			IN: "in",
			"NOT IN": "not_in",
			"GLOBAL IN": "global_in",
			"GLOBAL NOT IN": "global_not_in",
		}),
		betweenRule,
		{ isComparison: true },
	),
);

const IS = keyword("IS");
const NULL = keyword("NULL");

const nullCheckRule: Rule<Expression> = rule("nullity checking", (parser) => {
	const node = comparisonRule(parser);
	if (!node || !parser.keyword(IS)) return node;
	const negative = parser.keyword(NOT);
	return parser.keyword(NULL) ? call(negative ? "is_not_null" : "is_null", node) : undefined;
});

const notRule = named("logical-NOT expression", prefixOperators(operators({ NOT: "not" }), nullCheckRule));
const andRule = named("logical-AND expression", chainOperator("AND", "and", notRule));

/** An expression up to `OR`, for the conditions of joins and constraints. */
export const conditionRule = named("logical-OR expression", chainOperator("OR", "or", andRule));

const ternaryRule: Rule<Expression> = rule("expression with ternary operator", (parser) => {
	const condition = conditionRule(parser);
	if (!condition || !parser.token(Token.QuestionMark, false)) return condition;
	const yes = conditionRule(parser);
	if (!yes || !parser.token(Token.Colon)) return undefined;
	const no = conditionRule(parser);
	return no && call("if", condition, yes, no);
});

const lambdaParameters = list((parser) => nameRule(parser));

/** `x -> x + 1`, `(x, y) -> x + y`, or an expression that is no lambda. */
export const lambdaRule: Rule<Expression> = rule("lambda expression", (parser) => {
	const start = parser.pos;
	const hasBrackets = parser.token(Token.OpeningRoundBracket);
	const names = lambdaParameters(parser);
	if (names && (!hasBrackets || parser.token(Token.ClosingRoundBracket)) && parser.token(Token.Arrow)) {
		const body = ternaryRule(parser);
		return body && call("lambda", call("tuple_cast", ...names.map((name) => identifier(name))), body);
	}
	parser.pos = start;
	return ternaryRule(parser);
});
