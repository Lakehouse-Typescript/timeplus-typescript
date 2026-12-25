import type { ExplainQuery, Expression, FunctionCall, OrderByElement, SelectUnion, Subquery, TypeNode } from "./ast.ts";
import { formatType, typeRule } from "./data-type.ts";
import {
	aliasedExpression,
	aliasedTableArgument,
	aliasWithAsRule,
	aliasWithoutAsRule,
	asteriskRule,
	columnsRule,
	compoundNameOrParameterRule,
	globalVariableRule,
	looselyAliasedExpression,
	parameterRule,
	qualifiedAsteriskRule,
	qualifiedColumnsRule,
} from "./identifiers.ts";
import { call, shortIntervalRule } from "./intervals.ts";
import { Token } from "./lexer.ts";
import { arrayOfLiteralsRule, literalRule, numberRule, stringLiteral, stringRule, tupleOfLiteralsRule } from "./literals.ts";
import { type Keyword, list, namedKeyword, type Parser, type Rule, rule } from "./parser.ts";
import { orderByElementRule } from "./order-by.ts";
import { rewriteQuantifier } from "./quantifiers.ts";
import { selectUnionRule } from "./select.ts";
import { settingsListRule } from "./settings.ts";
import { castOperatorRule, jsonPathRule } from "./simple-expressions.ts";

import {
	OPERAND,
	OPERATOR,
	type Next,
	parseOperator,
	notOperator,
	negateOperator,
	jsonPathOperator,
	finishBetween,
} from "./expression-operators.ts";
import {
	type Layer,
	ExpressionLayer,
	ListLayer,
	ALL,
	RoundBracketsLayer,
	IntervalLayer,
	CaseLayer,
	ViewLayer,
	callLayer,
} from "./expression-layers.ts";

/**
 * Expressions are read with stacks of operands and operators and not by functions that call each other,
 * so that long and deeply nested ones take neither much time nor much of the call stack.
 * There is one layer of stacks for each pair of brackets or call that is open.
 */

// Helpers for the calls that expressions are made of

/** `CAST(value AS type)` */
export function castTo(value: Expression, type: TypeNode): FunctionCall {
	return call("cast", value, stringLiteral(formatType(type)));
}

/** `value BETWEEN low AND high`; `value` is in the result twice. */
export function makeBetween(negative: boolean, value: Expression, low: Expression, high: Expression): FunctionCall {
	return negative
		? call("or", call("less", value, low), call("greater", value, high))
		: call("and", call("greater_or_equals", value, low), call("less_or_equals", value, high));
}

/** Finds `2014-01-01` as an argument, which is a subtraction but was meant to be a string. */
export function isUnquotedDate(text: string): boolean {
	return /^[23]\d{3}-\d\d-\d\d$/.test(text);
}

function selectFromFunction(func: FunctionCall): SelectUnion {
	return {
		kind: "union",
		queries: [{ kind: "select", select: [{ kind: "asterisk" }], from: [{ kind: "table", table: { kind: "table_expression", func } }] }],
		modes: [],
	};
}

/** The rule for `EXPLAIN` is set from outside: it needs the rules of all statements, and these need expressions. */
export const subqueryRules: { explain?: Rule<ExplainQuery> } = {};

/** `(SELECT …)`; `(EXPLAIN …)` selects from the function `viewExplain`. */
export const subqueryRule: Rule<Subquery> = rule("SELECT subquery", (parser) => {
	if (parser.type !== Token.OpeningRoundBracket) return undefined;
	parser.pos++;
	let query = selectUnionRule(parser);
	if (!query) {
		const explain = subqueryRules.explain?.(parser);
		query = explain && selectFromFunction(call("viewExplain", explain));
	}
	if (!query || parser.type !== Token.ClosingRoundBracket) return undefined;
	parser.pos++;
	return { kind: "subquery", query };
});

// The machine

const functionNameRule = rule("function name", (parser) => compoundNameOrParameterRule(parser));

const NOT = namedKeyword("NOT");
const INTERVAL = namedKeyword("INTERVAL");
const CASE = namedKeyword("CASE");
const DATE = namedKeyword("DATE");
const TIMESTAMP = namedKeyword("TIMESTAMP");
const ANY = namedKeyword("ANY");
const SETTINGS = namedKeyword("SETTINGS");
const IN_PARTITION = namedKeyword("IN PARTITION");

/** Reads one expression; keeps the layers that are open. */
export class Machine {
	readonly parser: Parser;
	readonly #layers: Layer[];
	/** The expression is an argument of a table function. */
	readonly #isTableFunction: boolean;
	next: Next = OPERAND;

	constructor(parser: Parser, isTableFunction: boolean) {
		this.parser = parser;
		this.#isTableFunction = isTableFunction;
		this.#layers = [new ExpressionLayer()];
	}

	run(): Expression | undefined {
		const layers = this.#layers;
		for (;;) {
			this.#advance();
			if (layers.length === 1) {
				const node = layers[0]!.result();
				if (node) return node;
			}
			// Go back to the last INTERVAL or CASE that can be a name, too.
			layers.pop();
			while (layers.length > 0 && !layers.at(-1)!.checkpoint) layers.pop();
			const layer = layers.at(-1);
			if (!layer) return undefined;
			this.next = OPERAND;
			this.parser.pos = layer.checkpoint!.pos;
			layer.wordIsName = layer.checkpoint!.word;
			layer.checkpoint = undefined;
		}
	}

	/** Reads on until nothing fits any more. */
	#advance(): void {
		const layers = this.#layers;
		while (this.parser.isValid()) {
			const layer = layers.at(-1)!;
			if (!layer.parse(this)) return;
			if (layer.finished) {
				if (layers.length === 1) return;
				this.next = OPERATOR;
				const node = layer.result();
				if (!node) return;
				layers.pop();
				layers.at(-1)!.operands.push(node);
				continue;
			}
			this.next = this.next === OPERAND ? this.#operand(layer) : this.#operator(layer);
			if (this.next === 0) return;
		}
	}

	#open(layer: Layer): Next {
		this.#layers.push(layer);
		return OPERAND;
	}

	#openCall(name: string, isCompound = false): Next {
		return this.#open(callLayer(this.parser.functionName(name), isCompound, this.#isTableFunction));
	}

	#operand(layer: Layer): Next {
		const { parser } = this;
		if (this.#isTableFunction) {
			if (layer instanceof ViewLayer) {
				const id = functionNameRule(parser);
				if (!id || !parser.token(Token.OpeningRoundBracket)) return 0;
				return this.#openCall(id.parameters ? "" : id.parts.join("."), id.parts.length > 1);
			}
			if (layer.isEmpty) {
				const start = parser.pos;
				if (parser.keyword(SETTINGS)) {
					const changes = settingsListRule(parser);
					if (changes) {
						layer.operands.push({ kind: "settings", changes: changes.changes });
						return OPERAND;
					}
					parser.pos = start;
				}
			}
		}
		const previous = layer.operators.at(-1)?.type;
		if (previous !== "tuple_element") {
			const cast = castOperatorRule(parser) ?? (parser.type === Token.Minus ? literalRule(parser) : undefined);
			if (cast) {
				layer.operands.push(cast);
				return OPERATOR;
			}
		}
		if (previous === "comparison") {
			const result = this.#quantifier(layer);
			if (result !== undefined) return result;
		}
		const interval = shortIntervalRule(parser);
		if (interval) {
			layer.operands.push(interval);
			return OPERATOR;
		}
		while (parser.type === Token.Plus) parser.pos++;
		if (parser.keyword(NOT)) {
			if (parser.type === Token.OpeningRoundBracket) {
				parser.pos++;
				return this.#openCall("not");
			}
			layer.pushOperator(notOperator);
			return OPERAND;
		}
		if (parser.type === Token.Minus) {
			parser.pos++;
			layer.pushOperator(negateOperator);
			return OPERAND;
		}
		return this.#special(layer) ?? this.#plainOperand(layer) ?? this.#callOrName(layer);
	}

	/** `= ANY (SELECT …)`; `undefined` if there is none. */
	#quantifier(layer: Layer): Next | undefined {
		const { parser } = this;
		const start = parser.pos;
		let quantifier: "any" | "all" = "any";
		let subquery = parser.keyword(ANY) ? subqueryRule(parser) : undefined;
		if (!subquery && parser.keyword(ALL)) {
			quantifier = "all";
			subquery = subqueryRule(parser);
		}
		if (!subquery) {
			parser.pos = start;
			return undefined;
		}
		const operand = layer.operators.length > 0 ? layer.operands.pop() : undefined;
		if (!operand) return 0;
		const node = call(layer.operators.pop()!.name, operand, subquery);
		if (!rewriteQuantifier(node, quantifier)) return 0;
		layer.operands.push(node);
		return OPERATOR;
	}

	/** INTERVAL and CASE, unless the parser came back to them. */
	#special(layer: Layer): Next | undefined {
		const { parser } = this;
		const { pos } = parser;
		const { wordIsName } = layer;
		layer.wordIsName = undefined;
		if (wordIsName !== "interval" && parser.keyword(INTERVAL)) {
			layer.checkpoint = { pos, word: "interval" };
			return this.#open(new IntervalLayer());
		}
		if (wordIsName !== "case" && parser.keyword(CASE)) {
			layer.checkpoint = { pos, word: "case" };
			return this.#open(new CaseLayer());
		}
		return undefined;
	}

	#prefixedString(word: Keyword, functionName: string): FunctionCall | undefined {
		const { parser } = this;
		const start = parser.pos;
		if (!parser.keyword(word)) return undefined;
		const text = stringRule(parser);
		if (text !== undefined) return call(functionName, stringLiteral(text));
		parser.pos = start;
		return undefined;
	}

	#plainOperand(layer: Layer): Next | undefined {
		const { parser } = this;
		const node =
			this.#prefixedString(DATE, "to_date") ??
			this.#prefixedString(TIMESTAMP, "to_datetime") ??
			tupleOfLiteralsRule(parser) ??
			arrayOfLiteralsRule(parser) ??
			numberRule(parser) ??
			literalRule(parser) ??
			asteriskRule(parser) ??
			qualifiedAsteriskRule(parser) ??
			columnsRule(parser) ??
			qualifiedColumnsRule(parser);
		if (!node) return undefined;
		layer.operands.push(node);
		return OPERATOR;
	}

	#callOrName(layer: Layer): Next {
		const { parser } = this;
		const start = parser.pos;
		const id = functionNameRule(parser);
		if (id && parser.type === Token.OpeningRoundBracket) {
			parser.pos++;
			return this.#openCall(id.parameters ? "" : id.parts.join("."), id.parts.length > 1);
		}
		parser.pos = start;
		let node: Expression | undefined = compoundNameOrParameterRule(parser) ?? parameterRule(parser);
		if (!node && parser.type === Token.OpeningRoundBracket) {
			node = subqueryRule(parser);
			if (!node) {
				parser.pos++;
				return this.#open(new RoundBracketsLayer());
			}
		}
		if (!node && parser.type === Token.OpeningSquareBracket) {
			parser.pos++;
			return this.#open(new ListLayer(Token.ClosingSquareBracket, "array_cast"));
		}
		node ??= globalVariableRule(parser);
		if (!node) return 0;
		layer.operands.push(node);
		return OPERATOR;
	}

	#alias(layer: Layer): Next {
		if (!layer.allowAlias || layer.hasAlias) return 0;
		const alias = (layer.aliasNeedsAs ? aliasWithAsRule : aliasWithoutAsRule)(this.parser);
		if (alias === undefined || !layer.setAlias(alias)) return 0;
		layer.hasAlias = true;
		return OPERATOR;
	}

	#operator(layer: Layer): Next {
		const { parser } = this;
		// `ALTER … UPDATE a = 1 IN PARTITION 2`
		if (parser.type === Token.BareWord && parser.silently(() => parser.peekKeyword(IN_PARTITION))) return 0;
		let op = parseOperator(parser);
		if (!op) return this.#alias(layer);
		if (op.type === "finish_if" && layer.openIfs === 0) op = jsonPathOperator;
		if (op.type === "lambda") {
			if (!layer.makeParameters()) return 0;
			layer.pushOperator(op);
			return OPERAND;
		}
		if (op.name === "and" && layer.openBetweens > 0) {
			layer.openBetweens--;
			op = finishBetween;
		}
		while ((layer.operators.at(-1)?.priority ?? 0) >= op.priority) {
			const previous = layer.operators.pop()!;
			if (previous.type === "mergeable" && previous.name === op.name) {
				op = { ...op, arity: op.arity + previous.arity - 1 };
				break;
			}
			const node = layer.reduce(previous);
			if (!node) return 0;
			layer.operands.push(node);
		}
		switch (op.type) {
			case "tuple_element": {
				// `(expression).*`
				const node = asteriskRule(parser) ?? columnsRule(parser);
				if (!node) break;
				const expression = layer.operands.pop();
				if (!expression) return 0;
				node.expression = expression;
				layer.operands.push(node);
				return OPERATOR;
			}
			case "null_check": {
				const node = layer.reduce(op);
				if (!node) return 0;
				layer.operands.push(node);
				return OPERATOR;
			}
			case "json_path": {
				const start = parser.pos;
				const path = jsonPathRule(parser);
				layer.pushOperator({ ...op, path: parser.textSince(start) });
				if (!path) return 0;
				layer.operands.push(path);
				return OPERATOR;
			}
			case "cast": {
				layer.pushOperator(op);
				const type = typeRule(parser);
				if (!type) return 0;
				layer.operands.push(stringLiteral(formatType(type)));
				return OPERATOR;
			}
			case "array_element":
				layer.pushOperator(op);
				return this.#open(new ListLayer(Token.ClosingSquareBracket));
			case "start_between":
			case "start_not_between":
				layer.openBetweens++;
		}
		layer.pushOperator(op);
		return OPERAND;
	}
}

// Rules for expressions and lists of them

export const expressionRule: Rule<Expression> = rule("lambda expression", (parser) => new Machine(parser, false).run());
export const tableFunctionExpressionRule: Rule<Expression> = rule("table function expression", (parser) => new Machine(parser, true).run());

const named = <T>(name: string, inner: Rule<T>): Rule<T> => rule(name, (parser) => inner(parser));

/** Expressions, each of which can have a name with `AS`; there may be none. */
export const expressions: Rule<Expression[]> = named(
	"list of expressions",
	list((parser) => aliasedExpression(parser)),
);
/** The same, but `AS` can be left out. */
export const looseExpressions: Rule<Expression[]> = named(
	"list of expressions",
	list((parser) => looselyAliasedExpression(parser)),
);
const nonEmpty = (inner: Rule<Expression[]>): Rule<Expression[]> =>
	rule("not empty list of expressions", (parser) => {
		const found = inner(parser);
		return found && found.length > 0 ? found : undefined;
	});
export const nonEmptyExpressions = nonEmpty(expressions);
export const nonEmptyLooseExpressions = nonEmpty(looseExpressions);
/** Arguments of a table function. */
export const tableFunctionExpressions: Rule<Expression[]> = named(
	"list of expressions",
	list((parser) => aliasedTableArgument(parser)),
);
export const orderByList: Rule<OrderByElement[]> = named(
	"order by expression",
	list((parser) => orderByElementRule(parser), undefined, false),
);
