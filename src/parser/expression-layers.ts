import { DbError } from "../common/errors.ts";
import type { Expression, FunctionCall } from "./ast.ts";
import { typeRule } from "./data-type.ts";
import { aliasedExpression, canHaveAlias, nameRule } from "./identifiers.ts";
import { call, extractFunctionName, intervalCall, parseIntervalKind } from "./intervals.ts";
import { Token } from "./lexer.ts";
import { literal, numberRule, stringLiteral, stringRule } from "./literals.ts";
import { namedKeyword, Parser } from "./parser.ts";
import { selectUnionRule } from "./select.ts";
import { parseAllOrDistinct, parseViewQuery } from "./simple-expressions.ts";
import { parseFilterAndOver } from "./windows.ts";

import { OPERAND, OPERATOR, type Operator } from "./expression-operators.ts";
import { type Machine, castTo, isUnquotedDate, makeBetween } from "./expressions.ts";

/** What is open while an expression is read: brackets, calls, `CASE` and so on, each with its operands and operators. */

export interface Checkpoint {
	pos: number;
	word: "interval" | "case";
}

/** Reads arguments of something, for example of a call. Knows what separates and what ends them, and what they become. */
export abstract class Layer {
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

export const FROM = namedKeyword("FROM");

/** The bottom layer: one expression. */
export class ExpressionLayer extends Layer {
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
export class ListLayer extends Layer {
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
export class TupleLayer extends ListLayer {
	constructor() {
		super(Token.ClosingRoundBracket, "tuple_cast");
	}

	override parse(machine: Machine): boolean {
		return super.parse(machine) && !(this.finished && machine.parser.type === Token.Arrow);
	}
}

export const ALL = namedKeyword("ALL");
export const DISTINCT = namedKeyword("DISTINCT");
export const FILTER = namedKeyword("FILTER");
export const OVER = namedKeyword("OVER");

export class CallLayer extends Layer {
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
export class RoundBracketsLayer extends Layer {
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

export const AS = namedKeyword("AS");

/** `CAST(x AS type)`, `CAST(x AS name AS type)`, `CAST(x, 'type')` */
export class CastLayer extends Layer {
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
export class ExtractLayer extends ListLayer {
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

export const FOR = namedKeyword("FOR");

/** `SUBSTRING(x FROM 1 FOR 2)` and `substring(x, 1, 2)` */
export class SubstringLayer extends Layer {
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

export const IN = namedKeyword("IN");

/** `POSITION(x IN y)` and `position(y, x)` */
export class PositionLayer extends Layer {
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
export class ExistsLayer extends Layer {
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

export const trimSides = [
	[namedKeyword("BOTH"), "both"],
	[namedKeyword("LEADING"), "left"],
	[namedKeyword("TRAILING"), "right"],
] as const;

/** `TRIM(BOTH 'x' FROM y)`, `TRIM(y)`, `LTRIM(y)`, … */
export class TrimLayer extends Layer {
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
export class DateLayer extends ListLayer {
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
export class IntervalLayer extends Layer {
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

export const WHEN = namedKeyword("WHEN");
export const THEN = namedKeyword("THEN");
export const ELSE = namedKeyword("ELSE");
export const END = namedKeyword("END");

/** `CASE x WHEN 1 THEN 'a' ELSE 'b' END` */
export class CaseLayer extends Layer {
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
export class ViewLayer extends Layer {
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

export const specialLayers: Readonly<Record<string, () => Layer>> = {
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

export function callLayer(name: string, isCompound: boolean, isTableFunction: boolean): Layer {
	const lower = name.toLowerCase();
	if (isTableFunction && lower === "view") return new ViewLayer(false);
	if (isTableFunction && lower === "viewifpermitted") return new ViewLayer(true);
	if (name === "tuple_cast") return new TupleLayer();
	return Object.hasOwn(specialLayers, lower) ? specialLayers[lower]!() : new CallLayer(name, isCompound);
}
