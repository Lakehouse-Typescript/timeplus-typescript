import { DbError } from "../common/errors.ts";
import type { ExplainQuery, Expression, FunctionCall, OrderByElement, SelectUnion, Subquery, TypeNode } from "./ast.ts";
import { formatType, typeRule } from "./data-type.ts";
import {
	aliasedExpression,
	aliasedTableArgument,
	aliasWithAsRule,
	aliasWithoutAsRule,
	asteriskRule,
	canHaveAlias,
	columnsRule,
	compoundNameOrParameterRule,
	globalVariableRule,
	looselyAliasedExpression,
	nameRule,
	parameterRule,
	qualifiedAsteriskRule,
	qualifiedColumnsRule,
} from "./identifiers.ts";
import { call, extractFunctionName, intervalCall, parseIntervalKind, shortIntervalRule } from "./intervals.ts";
import { Token } from "./lexer.ts";
import { arrayOfLiteralsRule, literal, literalRule, numberRule, stringLiteral, stringRule, tupleOfLiteralsRule } from "./literals.ts";
import { type Keyword, list, namedKeyword, Parser, type Rule, rule } from "./parser.ts";
import { orderByElementRule } from "./order-by.ts";
import { rewriteQuantifier } from "./quantifiers.ts";
import { selectUnionRule } from "./select.ts";
import { settingsListRule } from "./settings.ts";
import { castOperatorRule, jsonPathRule, parseAllOrDistinct, parseViewQuery } from "./simple-expressions.ts";
import { parseFilterAndOver } from "./windows.ts";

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

// Operators

const OPERAND = 1;
const OPERATOR = 2;
/** What has to follow, or that there is nothing that can. */
type Next = typeof OPERAND | typeof OPERATOR | 0;

type OperatorType =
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

interface Operator {
	readonly name: string;
	/** A higher one binds closer. */
	readonly priority: number;
	/** How many operands it takes. */
	readonly arity: number;
	readonly type: OperatorType;
	/** Text of the path of a json operator. */
	readonly path?: string;
}

const operator = (name: string, priority: number, arity: number, type: OperatorType = "plain"): Operator => ({
	name,
	priority,
	arity,
	type,
});

/** Operators behind an operand, in the order in which they are tried. */
const operatorTable: readonly (readonly [string, Operator])[] = [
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

const isWord = (text: string): boolean => /^\w/.test(text);
const wordOperators = operatorTable.filter(([text]) => isWord(text)).map(([text, op]) => [namedKeyword(text), op] as const);
/** For each sign the operator and the words that are tried before it. */
const signOperators = new Map(
	operatorTable.flatMap(([text, op], i) => {
		const words = operatorTable.slice(0, i).filter(([other]) => isWord(other));
		return isWord(text) ? [] : [[text, { op, words: words.map(([word]) => namedKeyword(word)) }] as const];
	}),
);
const allWords = wordOperators.map(([word]) => word);

/** Reads an operator behind an operand. */
function parseOperator(parser: Parser): Operator | undefined {
	if (parser.type === Token.BareWord) return wordOperators.find(([word]) => parser.keyword(word))?.[1];
	const found = signOperators.get(parser.text);
	parser.expectWords(found?.words ?? allWords);
	if (found) parser.pos++;
	return found?.op;
}

const notOperator = operator("not", 5, 1, "not");
const negateOperator = operator("negate", 13, 1);
const jsonPathOperator = operator("json_value", 14, 2, "json_path");
const finishBetween = operator("", 8, 0, "finish_between");

// Layers

interface Checkpoint {
	pos: number;
	word: "interval" | "case";
}

/** Reads arguments of something, for example of a call. Knows what separates and what ends them, and what they become. */
abstract class Layer {
	readonly allowAlias: boolean;
	/** `AS` has to stand in front of a name. */
	readonly aliasNeedsAs: boolean;
	readonly operators: Operator[] = [];
	operands: Expression[] = [];
	/** Finished arguments. */
	elements: Expression[] = [];
	finished = false;
	openBetweens = 0;
	openIfs = 0;
	hasAlias = false;
	/** Where to go back to if INTERVAL or CASE turns out to be the name of a column. */
	checkpoint: Checkpoint | undefined;
	/** The word at which the parser went back; it is a name now. */
	wordIsName: Checkpoint["word"] | undefined;

	constructor(allowAlias = true, aliasNeedsAs = true) {
		this.allowAlias = allowAlias;
		this.aliasNeedsAs = aliasNeedsAs;
	}

	/** Reads what can stand between and behind the arguments; `false` if the text is wrong. */
	abstract parse(machine: Machine): boolean;

	/** What the finished layer stands for. */
	result(): Expression | undefined {
		return this.elements.length === 1 ? this.elements[0] : undefined;
	}

	get isEmpty(): boolean {
		return this.operators.length === 0 && this.operands.length === 0;
	}

	pushOperator(op: Operator): void {
		if (op.type === "start_if") this.openIfs++;
		else if (op.type === "finish_if") this.openIfs--;
		this.operators.push(op);
	}

	/** Takes operands from the end of the stack. */
	takeOperands(count: number): Expression[] | undefined {
		return count > this.operands.length ? undefined : this.operands.splice(this.operands.length - count, count);
	}

	/** Finishes `value BETWEEN low AND high`, whose start is the last operator. */
	#finishBetween(): FunctionCall | undefined {
		const type = this.operators.pop()?.type;
		if (type !== "start_between" && type !== "start_not_between") return undefined;
		const operands = this.takeOperands(3);
		return operands && makeBetween(type === "start_not_between", operands[0]!, operands[1]!, operands[2]!);
	}

	/** Makes the call of an operator that was taken from the stack. */
	reduce(op: Operator): FunctionCall | undefined {
		if (op.type === "finish_between") return this.#finishBetween();
		const args = this.takeOperands(op.arity);
		if (!args) return undefined;
		const node: FunctionCall = { kind: "function", name: op.name, args };
		if (op.type === "lambda") node.lambda = true;
		return node;
	}

	/** Makes one element of all operands and operators. */
	mergeElement(asOperand = false): boolean {
		this.hasAlias = false;
		for (let op = this.operators.pop(); op; op = this.operators.pop()) {
			if (op.type === "start_if" || op.type === "start_between" || op.type === "start_not_between") return false;
			if (op.type === "finish_if" && this.operators.pop()?.type !== "start_if") return false;
			const node = this.reduce(op);
			if (!node) return false;
			const [column] = node.args;
			if (op.type === "json_path" && column?.kind === "identifier") node.codeName = `${column.parts.join(".")}:${op.path}`;
			this.operands.push(node);
		}
		const node = this.operands.pop();
		if (!node) return false;
		const isAll = this.operands.length === 0;
		(asOperand ? this.operands : this.elements).push(node);
		return isAll;
	}

	/** Turns what was read in front of `->` into the parameters of a lambda. */
	makeParameters(): boolean {
		if (this.isEmpty) {
			this.operands.push(call("tuple_cast"));
			return true;
		}
		if (this.operands.length !== 1 || this.operators.length > 0 || !this.mergeElement()) return false;
		const last = this.elements.at(-1)!;
		if (last.kind === "function" && last.name === "tuple_cast") {
			this.operands.push(this.elements.pop()!);
			return last.args.every((arg) => arg.kind === "identifier");
		}
		let first = this.elements.length;
		while (first > 0 && this.elements[first - 1]!.kind === "identifier") first--;
		if (first === this.elements.length) return false;
		this.operands.push(call("tuple_cast", ...this.elements.splice(first)));
		return true;
	}

	/** Gives a name to the last operand. */
	setAlias(alias: string): boolean {
		if (!this.mergeElement(true)) return false;
		const node = this.operands.at(-1);
		if (!node || !canHaveAlias(node)) return false;
		node.alias = alias;
		return true;
	}

	/** Goes on to the next argument if the current one ends here. */
	protected nextElement(machine: Machine): boolean {
		machine.next = OPERAND;
		return this.mergeElement();
	}
}

const FROM = namedKeyword("FROM");

/** The bottom layer: one expression. */
class ExpressionLayer extends Layer {
	constructor() {
		super(false);
	}

	parse({ parser }: Machine): boolean {
		if (parser.type === Token.Comma) this.finished = true;
		return true;
	}

	override result(): Expression | undefined {
		return this.mergeElement() ? super.result() : undefined;
	}
}

/** Arguments with commas between them up to a closing bracket. */
class ListLayer extends Layer {
	readonly end: number;
	readonly #name: string | undefined;

	/** The elements become the arguments of `name`; without a name there has to be exactly one. */
	constructor(end: number, name?: string, aliasNeedsAs = true) {
		super(true, aliasNeedsAs);
		this.end = end;
		this.#name = name;
	}

	parse(machine: Machine): boolean {
		const { parser } = machine;
		if (parser.token(Token.Comma)) return this.nextElement(machine);
		if (parser.token(this.end)) {
			machine.next = OPERATOR;
			if ((!this.isEmpty || this.elements.length > 0) && !this.mergeElement()) return false;
			this.finished = true;
		}
		return true;
	}

	override result(): Expression | undefined {
		return this.#name === undefined ? super.result() : { kind: "function", name: this.#name, args: this.elements };
	}
}

/** `tuple_cast(…)`, which is no call if `->` follows. */
class TupleLayer extends ListLayer {
	constructor() {
		super(Token.ClosingRoundBracket, "tuple_cast");
	}

	override parse(machine: Machine): boolean {
		return super.parse(machine) && !(this.finished && machine.parser.type === Token.Arrow);
	}
}

const ALL = namedKeyword("ALL");
const DISTINCT = namedKeyword("DISTINCT");
const FILTER = namedKeyword("FILTER");
const OVER = namedKeyword("OVER");

class CallLayer extends Layer {
	readonly #name: string;
	readonly #isCompound: boolean;
	#modifier: "all" | "distinct" | "none" | undefined;
	#begin = 0;
	#parameters: Expression[] | undefined;

	constructor(name: string, isCompound = false) {
		super();
		this.#name = name;
		this.#isCompound = isCompound;
	}

	parse(machine: Machine): boolean {
		const { parser } = machine;
		if (!this.#modifier) {
			this.#modifier = parseAllOrDistinct(parser, ALL, DISTINCT);
			if (!this.#modifier) return false;
			this.#begin = parser.begin;
		}
		if (parser.token(Token.Comma)) return this.nextElement(machine);
		if (!parser.token(Token.ClosingRoundBracket)) return true;
		machine.next = OPERATOR;
		if ((!this.isEmpty || this.elements.length > 0) && !this.mergeElement()) return false;
		if (this.#name === "toDate") this.#checkDate(parser);
		if (this.#parameters || !parser.token(Token.OpeningRoundBracket)) return this.#finish(parser);
		// The brackets that ended were the parameters of an aggregate function.
		this.#parameters = this.elements;
		this.elements = [];
		machine.next = OPERAND;
		if (this.#modifier === "distinct") return false;
		this.#modifier = parseAllOrDistinct(parser, ALL, DISTINCT);
		return this.#modifier !== undefined;
	}

	#checkDate(parser: Parser): void {
		const text = parser.sql.slice(this.#begin, parser.begin);
		if (!isUnquotedDate(text)) return;
		throw new DbError("SYNTAX_ERROR", `Argument of function toDate is unquoted: toDate(${text}), must be: toDate('${text}')`);
	}

	#finish(parser: Parser): boolean {
		const node: FunctionCall = {
			kind: "function",
			name: this.#modifier === "distinct" ? `${this.#name}_distinct` : this.#name,
			args: this.elements,
		};
		if (this.#isCompound) node.compoundName = true;
		if (this.#parameters) node.parameters = this.#parameters;
		if (!parseFilterAndOver(parser, node, FILTER, OVER)) return false;
		this.elements = [node];
		this.finished = true;
		return true;
	}
}

/** Brackets around one expression, a tuple or the parameters of a lambda. */
class RoundBracketsLayer extends Layer {
	#isTuple = false;

	parse(machine: Machine): boolean {
		const { parser } = machine;
		if (parser.token(Token.Comma)) {
			this.#isTuple = true;
			if (!this.nextElement(machine)) return false;
		}
		if (parser.token(Token.ClosingRoundBracket)) {
			machine.next = OPERATOR;
			if (!this.isEmpty && !this.mergeElement()) return false;
			if (!this.#isTuple && this.elements.length === 1) {
				const [first] = this.elements;
				// (('a', 'b')) is a tuple of a tuple, and `(x) -> …` a lambda.
				this.#isTuple = (first!.kind === "literal" && first!.value.type === "tuple") || parser.type === Token.Arrow;
			}
			this.finished = true;
		}
		return true;
	}

	override result(): Expression | undefined {
		if (!this.#isTuple && this.elements.length === 1) return this.elements[0];
		return { kind: "function", name: "tuple_cast", args: this.elements };
	}
}

const AS = namedKeyword("AS");

/** `CAST(x AS type)`, `CAST(x AS name AS type)`, `CAST(x, 'type')` */
class CastLayer extends Layer {
	#isPlain = false;

	constructor() {
		super(true, false);
	}

	parse(machine: Machine): boolean {
		const { parser } = machine;
		if (!this.#isPlain) {
			if (parser.keyword(AS)) return this.#parseAs(machine);
			if (parser.token(Token.Comma)) {
				this.#isPlain = true;
				return this.nextElement(machine);
			}
			return true;
		}
		if (!parser.token(Token.ClosingRoundBracket)) return true;
		if (!this.mergeElement() || this.elements.length !== 2) return false;
		return this.#finish(call("cast", ...this.elements));
	}

	#finish(node: FunctionCall): true {
		this.elements = [node];
		this.finished = true;
		return true;
	}

	/** Reads what stands behind the first `AS`: a name with `AS type` or a comma behind it, or a type. */
	#parseAs(machine: Machine): boolean {
		const { parser } = machine;
		const start = parser.pos;
		let alias = nameRule(parser);
		if (alias !== undefined && parser.keyword(AS)) {
			const type = typeRule(parser);
			if (type && parser.token(Token.ClosingRoundBracket)) {
				return this.setAlias(alias) && this.mergeElement() && this.#finish(castTo(this.elements[0]!, type));
			}
		}
		parser.pos = start;
		alias = nameRule(parser);
		if (alias !== undefined && parser.token(Token.Comma)) {
			machine.next = OPERAND;
			this.#isPlain = true;
			return this.setAlias(alias) && this.mergeElement();
		}
		parser.pos = start;
		const type = typeRule(parser);
		if (!type || !parser.token(Token.ClosingRoundBracket)) return false;
		return this.mergeElement() && this.#finish(castTo(this.elements[0]!, type));
	}
}

/** `EXTRACT(YEAR FROM x)` and the function `extract` */
class ExtractLayer extends ListLayer {
	#started = false;
	#functionName: string | undefined;

	constructor() {
		super(Token.ClosingRoundBracket, "extract", false);
	}

	override parse(machine: Machine): boolean {
		const { parser } = machine;
		if (!this.#started) {
			this.#started = true;
			const start = parser.pos;
			const unit = parseIntervalKind(parser);
			if (unit && parser.keyword(FROM)) {
				this.#functionName = extractFunctionName(unit);
				return true;
			}
			parser.pos = start;
		}
		if (this.#functionName === undefined) return super.parse(machine);
		if (parser.token(Token.ClosingRoundBracket)) {
			if (!this.mergeElement()) return false;
			this.finished = true;
		}
		return true;
	}

	override result(): Expression | undefined {
		if (this.#functionName === undefined) return super.result();
		return this.elements[0] && call(this.#functionName, this.elements[0]);
	}
}

const FOR = namedKeyword("FOR");

/** `SUBSTRING(x FROM 1 FOR 2)` and `substring(x, 1, 2)` */
class SubstringLayer extends Layer {
	#state = 0;

	constructor() {
		super(true, false);
	}

	parse(machine: Machine): boolean {
		const { parser } = machine;
		if (this.#state === 0 && (parser.token(Token.Comma) || parser.keyword(FROM))) {
			if (!this.nextElement(machine)) return false;
			this.#state = 1;
		}
		if (this.#state === 1 && (parser.token(Token.Comma) || parser.keyword(FOR))) {
			if (!this.nextElement(machine)) return false;
			this.#state = 2;
		}
		if (this.#state > 0 && parser.token(Token.ClosingRoundBracket)) {
			if (!this.mergeElement()) return false;
			this.finished = true;
		}
		return true;
	}

	override result(): Expression {
		return { kind: "function", name: "substring", args: this.elements };
	}
}

const IN = namedKeyword("IN");

/** `POSITION(x IN y)` and `position(y, x)` */
class PositionLayer extends Layer {
	#state: "start" | "list" | "in" = "start";

	constructor() {
		super(true, false);
	}

	parse(machine: Machine): boolean {
		const { parser } = machine;
		if (this.#state === "start") {
			if (parser.token(Token.Comma)) {
				if (!this.nextElement(machine)) return false;
				this.#state = "list";
			}
			if (parser.keyword(IN)) {
				if (!this.nextElement(machine)) return false;
				this.#state = "in";
			}
		}
		if (this.#state === "list" && parser.token(Token.Comma) && !this.nextElement(machine)) return false;
		if (this.#state !== "start" && parser.token(Token.ClosingRoundBracket)) {
			if (!this.mergeElement()) return false;
			this.finished = true;
		}
		return true;
	}

	override result(): Expression {
		if (this.#state === "in" && this.elements.length === 2) this.elements.reverse();
		return { kind: "function", name: "position", args: this.elements };
	}
}

/** `EXISTS(SELECT …)` */
class ExistsLayer extends Layer {
	constructor() {
		super(true, false);
	}

	parse({ parser }: Machine): boolean {
		const query = selectUnionRule(parser);
		if (!query || !parser.token(Token.ClosingRoundBracket)) return false;
		this.elements = [call("exists", { kind: "subquery", query })];
		this.finished = true;
		return true;
	}
}

const trimSides = [
	[namedKeyword("BOTH"), "both"],
	[namedKeyword("LEADING"), "left"],
	[namedKeyword("TRAILING"), "right"],
] as const;

/** `TRIM(BOTH 'x' FROM y)`, `TRIM(y)`, `LTRIM(y)`, … */
class TrimLayer extends Layer {
	#side: "both" | "left" | "right";
	#state: "start" | "characters" | "value" = "start";
	/** The characters to remove, with those escaped that mean something in a pattern. */
	#removed: Expression | undefined;

	constructor(side: "both" | "left" | "right") {
		super(true, false);
		this.#side = side;
	}

	parse(machine: Machine): boolean {
		const { parser } = machine;
		if (this.#state === "start") {
			const given = this.#side === "both" ? trimSides.find(([word]) => parser.keyword(word)) : undefined;
			if (given) this.#side = given[1];
			this.#state = given ? "characters" : "value";
		}
		if (this.#state === "characters" && parser.keyword(FROM)) {
			if (!this.nextElement(machine)) return false;
			this.#removed = call("regexp_quote_meta", this.elements[0]!);
			this.elements = [];
			this.#state = "value";
		}
		if (this.#state === "value" && parser.token(Token.ClosingRoundBracket)) {
			if (!this.mergeElement()) return false;
			this.finished = true;
		}
		return true;
	}

	override result(): Expression {
		const removed = this.#removed;
		if (!removed) return call(`trim_${this.#side}`, ...this.elements);
		const start = [stringLiteral("^["), removed];
		const end = [removed, stringLiteral("]+$")];
		const parts = {
			both: [...start, stringLiteral("]+|["), ...end],
			left: [...start, stringLiteral("]+")],
			right: [stringLiteral("["), ...end],
		}[this.#side];
		const name = this.#side === "both" ? "replace_regexp_all" : "replace_regexp_one";
		return call(name, ...this.elements, call("concat", ...parts), stringLiteral(""));
	}
}

/** `DATE_ADD(DAY, 1, x)`, `date_diff(DAY, x, y)`, and the same with commas only */
class DateLayer extends ListLayer {
	readonly #functionName: "plus" | "minus" | "date_diff";
	#started = false;
	#unit: ReturnType<typeof parseIntervalKind>;

	constructor(functionName: "plus" | "minus" | "date_diff") {
		super(Token.ClosingRoundBracket, functionName, false);
		this.#functionName = functionName;
	}

	override parse(machine: Machine): boolean {
		if (!this.#started) {
			this.#started = true;
			this.#unit = parseIntervalKind(machine.parser);
			if (this.#unit) {
				if (!machine.parser.token(Token.Comma)) return false;
				if (this.#functionName !== "date_diff") machine.next = OPERAND;
			}
		}
		return super.parse(machine);
	}

	override result(): Expression | undefined {
		if (!this.#unit) return super.result();
		const [first, second] = this.elements;
		if (!first || !second) return undefined;
		if (this.#functionName === "date_diff") {
			return this.elements.length > 3 ? undefined : call("date_diff", stringLiteral(this.#unit), ...this.elements);
		}
		return call(this.#functionName, second, call(`to_interval_${this.#unit}`, first));
	}
}

/** `INTERVAL 1 DAY`, `INTERVAL '1 day'`, `INTERVAL '1 day 2 hour'` */
class IntervalLayer extends Layer {
	#started = false;

	constructor() {
		super(true, false);
	}

	parse(machine: Machine): boolean {
		const { parser } = machine;
		if (!this.#started) {
			this.#started = true;
			const start = parser.pos;
			const notes = parser.notes();
			const text = stringRule(parser);
			if (text === undefined) return this.#parseWithUnit(parser);
			const inner = new Parser(text, 0, parser.options);
			let value = numberRule(inner);
			if (!value) return false;
			if (!inner.isValid()) {
				// The unit follows behind the string.
				parser.pos = start;
				parser.setNotes(notes);
				return true;
			}
			do {
				const unit = value && parseIntervalKind(inner);
				if (!unit) return false;
				this.elements.push(intervalCall(unit, value!));
				if (!inner.isValid()) break;
				value = numberRule(inner);
			} while (value);
			this.finished = value !== undefined;
			return this.finished;
		}
		const unit = machine.next === OPERATOR ? parseIntervalKind(parser) : undefined;
		if (unit) {
			if (!this.mergeElement()) return false;
			this.elements = [{ kind: "function", name: `to_interval_${unit}`, args: this.elements }];
			this.finished = true;
		}
		return true;
	}

	#parseWithUnit(parser: Parser): boolean {
		const value = aliasedExpression(parser);
		if (!value) return true;
		const unit = parseIntervalKind(parser);
		if (!unit) return false;
		this.elements.push(intervalCall(unit, value));
		this.finished = true;
		return true;
	}

	override result(): Expression {
		return this.elements.length === 1 ? this.elements[0]! : { kind: "function", name: "tuple_cast", args: this.elements };
	}
}

const WHEN = namedKeyword("WHEN");
const THEN = namedKeyword("THEN");
const ELSE = namedKeyword("ELSE");
const END = namedKeyword("END");

/** `CASE x WHEN 1 THEN 'a' ELSE 'b' END` */
class CaseLayer extends Layer {
	#hasSubject = false;
	#state: "start" | "when" | "then" | "else" = "start";

	constructor() {
		super(true, false);
	}

	parse(machine: Machine): boolean {
		const { parser } = machine;
		if (this.#state === "start") {
			this.#hasSubject = !parser.peekKeyword(WHEN);
			this.#state = "when";
		}
		if (this.#state === "when") {
			if (parser.keyword(WHEN)) {
				if ((this.#hasSubject || this.elements.length > 0) && !this.mergeElement()) return false;
				machine.next = OPERAND;
				this.#state = "then";
			} else if (parser.keyword(ELSE)) {
				if (!this.nextElement(machine)) return false;
				this.#state = "else";
			} else if (parser.keyword(END)) {
				if (!this.mergeElement()) return false;
				this.elements.push(literal({ type: "null" }));
				this.finished = true;
			}
		}
		if (this.#state === "then" && parser.keyword(THEN)) {
			if (!this.nextElement(machine)) return false;
			this.#state = "when";
		}
		if (this.#state === "else" && parser.keyword(END)) {
			if (!this.mergeElement()) return false;
			this.finished = true;
		}
		return true;
	}

	override result(): Expression {
		return { kind: "function", name: this.#hasSubject ? "case_with_expression" : "multi_if", args: this.elements };
	}
}

/** `view(SELECT …)` and `view_if_permitted(SELECT … ELSE null(…))` */
class ViewLayer extends Layer {
	readonly #ifPermitted: boolean;
	#started = false;

	constructor(ifPermitted: boolean) {
		super();
		this.#ifPermitted = ifPermitted;
	}

	parse({ parser }: Machine): boolean {
		if (!this.#started) {
			this.#started = true;
			const query = parseViewQuery(parser);
			if (!query) return false;
			this.elements.push(query);
			if (this.#ifPermitted) return parser.keyword(ELSE);
			this.finished = parser.token(Token.ClosingRoundBracket);
			return this.finished;
		}
		if (parser.token(Token.ClosingRoundBracket)) {
			if (!this.mergeElement()) return false;
			this.finished = true;
		}
		return true;
	}

	override result(): Expression {
		return { kind: "function", name: this.#ifPermitted ? "view_if_permitted" : "view", args: this.elements };
	}
}

const specialLayers: Readonly<Record<string, () => Layer>> = {
	cast: () => new CastLayer(),
	extract: () => new ExtractLayer(),
	substring: () => new SubstringLayer(),
	position: () => new PositionLayer(),
	exists: () => new ExistsLayer(),
	trim: () => new TrimLayer("both"),
	ltrim: () => new TrimLayer("left"),
	rtrim: () => new TrimLayer("right"),
	grouping: () => new CallLayer("grouping"),
};
for (const [names, functionName] of [
	["dateadd,date_add,timestampadd,timestamp_add", "plus"],
	["datesub,date_sub,timestampsub,timestamp_sub", "minus"],
	["datediff,date_diff,timestampdiff,timestamp_diff", "date_diff"],
] as const) {
	for (const name of names.split(",")) (specialLayers as Record<string, () => Layer>)[name] = () => new DateLayer(functionName);
}

function callLayer(name: string, isCompound: boolean, isTableFunction: boolean): Layer {
	const lower = name.toLowerCase();
	if (isTableFunction && lower === "view") return new ViewLayer(false);
	if (isTableFunction && lower === "viewifpermitted") return new ViewLayer(true);
	if (name === "tuple_cast") return new TupleLayer();
	return Object.hasOwn(specialLayers, lower) ? specialLayers[lower]!() : new CallLayer(name, isCompound);
}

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
class Machine {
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
