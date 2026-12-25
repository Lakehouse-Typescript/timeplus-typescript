import { Token } from "./lexer.ts";
import { namedKeyword, type Parser } from "./parser.ts";

/** Operators of expressions, by how strongly they bind. */

export const OPERAND = 1;
export const OPERATOR = 2;
/** What has to follow, or that there is nothing that can. */
export type Next = typeof OPERAND | typeof OPERATOR | 0;

export type OperatorType =
	| "plain"
	| "comparison"
	/** Several of them make one call: `a AND b AND c`. */
	| "mergeable"
	| "array_element"
	| "tuple_element"
	| "null_check"
	| "start_between"
	| "start_not_between"
	| "finish_between"
	| "start_if"
	| "finish_if"
	| "cast"
	| "lambda"
	| "not"
	| "json_path";

export interface Operator {
	readonly name: string;
	/** A higher one binds closer. */
	readonly priority: number;
	/** How many operands it takes. */
	readonly arity: number;
	readonly type: OperatorType;
	/** Text of the path of a json operator. */
	readonly path?: string;
}

export const operator = (name: string, priority: number, arity: number, type: OperatorType = "plain"): Operator => ({
	name,
	priority,
	arity,
	type,
});

/** Operators behind an operand, in the order in which they are tried. */
export const operatorTable: readonly (readonly [string, Operator])[] = [
	["->", operator("lambda", 1, 2, "lambda")],
	["?", operator("", 2, 0, "start_if")],
	[":", operator("if", 3, 3, "finish_if")],
	["OR", operator("or", 3, 2, "mergeable")],
	["AND", operator("and", 4, 2, "mergeable")],
	["IS NOT DISTINCT FROM", operator("is_not_distinct_from", 6, 2)],
	["IS NULL", operator("is_null", 6, 1, "null_check")],
	["IS NOT NULL", operator("is_not_null", 6, 1, "null_check")],
	["BETWEEN", operator("", 7, 0, "start_between")],
	["NOT BETWEEN", operator("", 7, 0, "start_not_between")],
	["==", operator("equals", 9, 2, "comparison")],
	["!=", operator("not_equals", 9, 2, "comparison")],
	["<>", operator("not_equals", 9, 2, "comparison")],
	["<=", operator("less_or_equals", 9, 2, "comparison")],
	[">=", operator("greater_or_equals", 9, 2, "comparison")],
	["<", operator("less", 9, 2, "comparison")],
	[">", operator("greater", 9, 2, "comparison")],
	["=", operator("equals", 9, 2, "comparison")],
	["LIKE", operator("like", 9, 2)],
	["ILIKE", operator("ilike", 9, 2)],
	["NOT LIKE", operator("not_like", 9, 2)],
	["NOT ILIKE", operator("not_ilike", 9, 2)],
	["REGEXP", operator("match", 9, 2)],
	["IN", operator("in", 9, 2)],
	["NOT IN", operator("not_in", 9, 2)],
	["GLOBAL IN", operator("global_in", 9, 2)],
	["GLOBAL NOT IN", operator("global_not_in", 9, 2)],
	["||", operator("concat", 10, 2, "mergeable")],
	["+", operator("plus", 11, 2)],
	["-", operator("minus", 11, 2)],
	["*", operator("multiply", 12, 2)],
	["/", operator("divide", 12, 2)],
	["%", operator("modulo", 12, 2)],
	["MOD", operator("modulo", 12, 2)],
	["DIV", operator("int_div", 12, 2)],
	[".", operator("tuple_element", 14, 2, "tuple_element")],
	["[", operator("array_element", 14, 2, "array_element")],
	["::", operator("cast", 14, 2, "cast")],
];

export const isWord = (text: string): boolean => /^\w/.test(text);
export const wordOperators = operatorTable.filter(([text]) => isWord(text)).map(([text, op]) => [namedKeyword(text), op] as const);
/** For each sign the operator and the words that are tried before it. */
export const signOperators = new Map(
	operatorTable.flatMap(([text, op], i) => {
		const words = operatorTable.slice(0, i).filter(([other]) => isWord(other));
		return isWord(text) ? [] : [[text, { op, words: words.map(([word]) => namedKeyword(word)) }] as const];
	}),
);
export const allWords = wordOperators.map(([word]) => word);

/** Reads an operator behind an operand. */
export function parseOperator(parser: Parser): Operator | undefined {
	if (parser.type === Token.BareWord) return wordOperators.find(([word]) => parser.keyword(word))?.[1];
	const found = signOperators.get(parser.text);
	parser.expectWords(found?.words ?? allWords);
	if (found) parser.pos++;
	return found?.op;
}

export const notOperator = operator("not", 5, 1, "not");
export const negateOperator = operator("negate", 13, 1);
export const jsonPathOperator = operator("json_value", 14, 2, "json_path");
export const finishBetween = operator("", 8, 0, "finish_between");
