import { aggregateFunctionNames } from "../aggregates/aggregate-function.ts";
import { LibcxxMap } from "../aggregates/hash-map-order.ts";
import { type AggregateFunction, isAggregateFunctionName } from "../aggregates/index.ts";
import { type Column, ColumnConst, type Value } from "../columns/index.ts";
import type { Header, NameAndType } from "../common/block.ts";
import { stringToBytes } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { sipHash128 } from "../common/hash/index.ts";
import { findHints, formatNames, hintsSuffix } from "../common/hints.ts";
import { type FunctionContext, type FunctionDefinition, findFunction, functionNames } from "../functions/function.ts";
import type { Expression, FunctionCall, Identifier, Literal, LiteralValue, SelectQuery, SelectUnion } from "../parser/ast.ts";
import { backQuote, columnName, formatNode } from "../parser/index.ts";
import { ColumnSet } from "../processors/sets.ts";
import { GROUPING_SET_COLUMN } from "../processors/steps/aggregating.ts";
import {
	type ArrayType,
	type DataType,
	FunctionType,
	isArray,
	isTuple,
	makeType,
	parseTypeNode,
	removeLowCardinality,
	type TupleType,
	types,
} from "../types/index.ts";
import { type ActionNode, ActionsDag, lambdaFunction } from "./actions.ts";
import { type ConstantResult, evaluateSync } from "./constant.ts";
import { convertValue, valueKindName } from "./convert-value.ts";
import { type GroupingInfo, groupingFunction } from "./grouping.ts";
import { literalToValue, literalType, valueToLiteral } from "./literal.ts";
import { inFunctions, PreparedSet, type PreparedSets, setElementTypes } from "./set.ts";
import { lambdaParameters, walk } from "./tree.ts";

/** Column that `emit_version()` reads. */
export const EMIT_VERSION_COLUMN = "emit_version()";

/** Functions that users have made in other languages. */
export interface UserFunctions {
	find(name: string, context: FunctionContext): FunctionDefinition | undefined;
	isAggregate(name: string): boolean;
	/** An aggregate function for arguments of some types, by its name without suffixes. */
	findAggregate(
		name: string,
		argumentTypes: readonly DataType[],
		parameters: readonly Value[],
		isChangelog: boolean,
		context: FunctionContext,
	): AggregateFunction | undefined;
	/** The lambda of a function made with `CREATE FUNCTION name AS (x) -> …`. */
	sql(name: string): FunctionCall | undefined;
}

declare module "../functions/function.ts" {
	interface FunctionServices {
		userFunctions?: UserFunctions;
	}
}

export interface ExpressionOptions {
	/** Columns of the tables of the query, for messages about names that are there but cannot be used. */
	readonly sourceColumns?: Header;
	/** Without them `IN` gets a function that only has the right type. */
	readonly sets?: PreparedSets | undefined;
	/** Do the same just for `IN` with subqueries and tables. */
	readonly noSubqueries?: boolean;
	/** Leave out what is not constant. */
	readonly onlyConstants?: boolean;
	readonly grouping?: GroupingInfo | undefined;
	/** The results of window functions are among the columns. */
	readonly withWindowFunctions?: boolean;
	/** `{name:type}` is a column of its own, for `CREATE VIEW` with parameters. */
	readonly parameterizedView?: boolean;
}

/** Conditions that an index may use, but that no row has to meet. */
export interface IndexHint extends FunctionDefinition {
	readonly actions: ActionsDag;
}

export function isIndexHint(definition: FunctionDefinition | undefined): definition is IndexHint {
	return definition?.name === "index_hint" && "actions" in definition;
}

const isWindowCall = (node: FunctionCall): boolean => node.window !== undefined || node.windowName !== undefined;

/** True for calls of aggregate functions that are not window functions. */
export function isAggregateCall(node: Expression, context: FunctionContext): boolean {
	if (node.kind !== "function" || isWindowCall(node)) return false;
	return isAggregateFunctionName(node.name) || (context.services?.userFunctions?.isAggregate(node.name) ?? false);
}

/** Finds a function that anybody can call, or throws with names that may have been meant. */
export function getFunction(name: string, context: FunctionContext): FunctionDefinition {
	const definition = context.services?.userFunctions?.find(name, context) ?? findFunction(name);
	if (definition) return definition;
	const message = `Unknown function ${name}${hintsSuffix(findHints(name, functionNames()))}`;
	const aggregates = findHints(name, aggregateFunctionNames());
	const other = aggregates.length > 0 ? `: Or unknown aggregate function ${name}${hintsSuffix(aggregates)}` : "";
	throw new DbError("UNKNOWN_FUNCTION", message + other);
}

export function isInCall(node: Expression): node is FunctionCall {
	if (node.kind !== "function" || !inFunctions.has(node.name)) return false;
	if (node.args.length !== 2) {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			`Wrong number of arguments passed to function in. Expected: 2, passed: ${node.args.length}`,
		);
	}
	return true;
}

/** True for the right side of `IN` if it is a table or a query and not a list of values. */
export function isRowSource(node: Expression): node is Extract<Expression, { kind: "subquery" }> | Identifier {
	return node.kind === "subquery" || (node.kind === "identifier" && node.isTable === true);
}

/** Tells apart the right sides of `IN`: two that are written in the same way have the same set, whatever names they were given. */
export function setKey(node: Expression | SelectQuery | SelectUnion): string {
	const hash = sipHash128(stringToBytes(formatNode("alias" in node ? { ...node, alias: undefined } : node)));
	return `__set_${hash.toString(16)}`;
}

const isListCall = (node: Expression): node is FunctionCall =>
	node.kind === "function" && (node.name === "tuple_cast" || node.name === "array_cast");

function typeDepth(type: DataType): number {
	if (isArray(type)) return 1 + typeDepth(type.nested);
	if (isTuple(type)) return type.elements.length === 0 ? 1 : 1 + typeDepth(type.elements[0]!);
	return 0;
}

const literalKinds: Record<LiteralValue["type"], string> = {
	null: "Null",
	bool: "Bool",
	uint64: "UInt64",
	int64: "Int64",
	uint128: "UInt128",
	uint256: "UInt256",
	int128: "Int128",
	int256: "Int256",
	float64: "Float64",
	string: "String",
	array: "Array",
	tuple: "Tuple",
	map: "Map",
	decimal32: "Decimal32",
	decimal64: "Decimal64",
	decimal128: "Decimal128",
	decimal256: "Decimal256",
	uuid: "UUID",
	ipv4: "IPv4",
	ipv6: "IPv6",
};

/** A value from the right side of `IN` before it is known what it has to become. */
interface Element {
	convert(type: DataType): Value;
	/** The parts of a tuple; throws for anything else. */
	parts(problem: "type" | "set"): readonly Element[];
}

function literalElement(value: LiteralValue): Element {
	return {
		convert: (type) => literalToValue(value, type),
		parts(problem) {
			if (value.type === "tuple") return value.value.map(literalElement);
			throw new DbError(
				"INCORRECT_ELEMENT_OF_SET",
				`Invalid ${problem === "type" ? "type in" : "type of"} set. Expected tuple, got ${literalKinds[value.type]}`,
			);
		},
	};
}

function valueElement({ value, type }: Omit<ConstantResult, "column">, typed: boolean): Element {
	return {
		convert: (wanted) => convertValue(value, type, wanted, typed),
		parts(problem) {
			const plain = removeLowCardinality(type);
			if (isTuple(plain) && Array.isArray(value)) {
				return plain.elements.map((element, i) => valueElement({ value: value[i] as Value, type: element }, false));
			}
			throw new DbError(
				"INCORRECT_ELEMENT_OF_SET",
				`Invalid ${problem === "type" ? "type in" : "type of"} set. Expected tuple, got ${valueKindName(value, type)}`,
			);
		},
	};
}

/** Puts an expression graph together from expressions of the syntax tree, one column for each expression with its own name. */
interface Level {
	readonly dag: ActionsDag;
	readonly index: Map<string, ActionNode>;
	/** Names of the parameters of the lambda. */
	readonly parameters: ReadonlySet<string>;
}

/** Names that constants have been given, since two of them can look alike and have different types. */
const literalNames = new WeakMap<Literal, string>();

function sameLiteral(a: LiteralValue | undefined, b: LiteralValue | undefined): boolean {
	if (!a || !b || a.type !== b.type) return false;
	if (a.type === "null") return true;
	const [x, y] = [a.value, (b as typeof a).value];
	if (Array.isArray(x)) {
		const list = y as typeof x;
		if (x.length !== list.length) return false;
		return x.every((element, i) =>
			Array.isArray(element)
				? sameLiteral(element[0], (list[i] as typeof element)[0]) && sameLiteral(element[1], (list[i] as typeof element)[1])
				: sameLiteral(element, list[i] as LiteralValue),
		);
	}
	return x === y || (Number.isNaN(x) && Number.isNaN(y));
}

/**
 * Adds expressions to an {@link ActionsDag}. A column is found by the name of the expression that it is the value of, so everything that
 * the graph gives already, such as the results of aggregate functions, is not computed again.
 */
export class ExpressionBuilder {
	readonly context: FunctionContext;
	readonly #options: ExpressionOptions;
	readonly #levels: Level[];
	#nextSuffix: number;
	/** Looking at the arguments of a function that has to run after window functions. */
	#mayDependOnWindow = false;
	#sawWindow = false;

	constructor(dag: ActionsDag, options: ExpressionOptions = {}) {
		this.context = dag.context;
		this.#options = options;
		const index = new Map<string, ActionNode>();
		for (const node of dag.outputs) if (!index.has(node.name)) index.set(node.name, node);
		this.#levels = [{ dag, index, parameters: new Set() }];
		this.#nextSuffix = dag.outputs.length + 1;
	}

	get #last(): Level {
		return this.#levels[this.#levels.length - 1]!;
	}

	#has(name: string): boolean {
		return this.#last.index.has(name);
	}

	#uniqueName(prefix: string): string {
		let name = prefix;
		while (this.#has(name)) name = `${prefix}_${this.#nextSuffix++}`;
		return name;
	}

	/** Position of the innermost lambda that a column belongs to. */
	#levelOf(name: string): number {
		for (let i = this.#levels.length - 1; i >= 0; i--) {
			const { parameters, index } = this.#levels[i]!;
			if (parameters.has(name)) return i;
			const node = index.get(name);
			if (node && (node.kind !== "input" || i === 0)) return i;
		}
		throw new DbError("UNKNOWN_IDENTIFIER", `Unknown identifier: ${name}`);
	}

	/** Makes a node known at its level, and as an input of all lambdas inside of it. */
	#publish(level: number, node: ActionNode): void {
		for (let i = level; i < this.#levels.length; i++) {
			const { dag, index } = this.#levels[i]!;
			if (index.has(node.name)) throw new DbError("DUPLICATE_COLUMN", `Column '${node.name}' already exists`);
			const known = i === level ? node : dag.addInput(node.name, node.type, node.constant);
			index.set(node.name, known);
			dag.outputs.push(known);
		}
	}

	#addConstant(name: string, type: DataType, column: Column): void {
		this.#publish(0, this.#levels[0]!.dag.addConstant(name, type, column));
	}

	#addAlias(name: string, alias: string): void {
		const level = this.#levelOf(name);
		const { dag, index } = this.#levels[level]!;
		this.#publish(level, dag.addAlias(index.get(name)!, alias));
	}

	#arrayName(node: Expression): string {
		const name = columnName(node);
		return this.#has(name) ? name : this.nameOf(node);
	}

	#addArrayJoin(source: string, name: string): void {
		this.#levelOf(source);
		const { dag, index } = this.#levels[0]!;
		const node = index.get(source);
		if (!node) throw new DbError("BAD_ARGUMENTS", `Expression with array_join cannot depend on lambda argument: ${source}`);
		this.#publish(0, dag.addArrayJoin(node, name));
	}

	#addFunction(definition: FunctionDefinition, args: readonly string[], name: string): void {
		const level = args.reduce((most, arg) => Math.max(most, this.#levelOf(arg)), 0);
		const { dag, index } = this.#levels[level]!;
		const children = args.map((arg) => index.get(arg)!);
		this.#publish(level, dag.addFunction(definition, children, name));
	}

	/** Name of the column that an expression has here. */
	nameOf(node: Expression): string {
		return (node.kind === "literal" && literalNames.get(node)) || columnName(node);
	}

	/** The column of an expression that was visited before. Undefined if it is not constant and only constants are wanted. */
	find(node: Expression): ActionNode | undefined {
		const name = this.nameOf(node);
		const found = this.#last.index.get(name);
		if (found || this.#options.onlyConstants) return found;
		throw new DbError(
			"UNKNOWN_IDENTIFIER",
			`Unknown identifier: ${name}; there are columns: ${this.#last.dag.outputs.map((output) => output.name).join(", ")}`,
		);
	}

	/** Adds a list of expressions. `untuple(…)` in it is replaced by the elements of the tuple. */
	visitAll(list: Expression[]): void {
		for (let i = 0; i < list.length; i++) {
			const node = list[i]!;
			if (node.kind === "function" && node.name === "untuple") {
				const elements = this.#untuple(node);
				if (elements.length === 0) continue;
				list.splice(i, 1, ...elements);
				i += elements.length - 1;
			} else this.visit(node);
		}
	}

	/** Adds the column of an expression and all that it needs. */
	visit(node: Expression): void {
		switch (node.kind) {
			case "identifier":
				this.#visitIdentifier(node);
				break;
			case "literal":
				this.#visitLiteral(node);
				break;
			case "function":
				this.#visitFunction(node);
				break;
			case "session_range":
				this.visit(node.start);
				this.visit(node.end);
				this.#addConstant(columnName(node), types.nothing, types.nothing.defaults(1));
				break;
		}
	}

	#visitIdentifier(node: Identifier): void {
		const name = columnName(node);
		if (this.#has(name) || this.#options.onlyConstants) return;
		if (this.#options.sourceColumns?.some((column) => column.name === name)) {
			const names = new LibcxxMap<true>();
			for (const output of this.#last.dag.outputs) if (!names.get(output.name)) names.add(output.name, true);
			const known = formatNames([...names.entries()].map(([key]) => key as string));
			throw new DbError(
				"NOT_AN_AGGREGATE",
				`Column ${backQuote(name)} is not under aggregate function and not in GROUP BY. Have columns: ${known}`,
			);
		}
		if (node.preferAlias && node.alias) this.#addAlias(node.parts.join("."), node.alias);
	}

	#visitLiteral(node: Literal): void {
		const { settings } = this.context;
		const useVariant = settings.bool("allow_experimental_variant_type") && settings.bool("use_variant_as_common_type");
		const known = literalNames.get(node);
		if (known !== undefined && this.#has(known)) return;
		const type = literalType(node.value, useVariant);
		const column = type.columnOf([literalToValue(node.value, type)]);
		let name = known;
		if (name === undefined) {
			name = columnName(node);
			const existing = this.#last.index.get(name);
			const same = existing?.constant && !(existing.constant instanceof ColumnSet);
			if (same && sameLiteral(valueToLiteral(existing.constant!.get(0), existing.type), valueToLiteral(column.get(0), type))) {
				literalNames.set(node, name);
				return;
			}
			name = this.#uniqueName(name);
			literalNames.set(node, name);
		}
		this.#addConstant(name, type, column);
	}

	/** Makes `tuple_element(x, 1)`, `tuple_element(x, 2)`, … out of `untuple(x)`. */
	#untuple(node: FunctionCall): FunctionCall[] {
		if (node.args.length !== 1) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Number of arguments for function untuple doesn't match. Passed ${node.args.length}, should be 1`,
			);
		}
		const [tuple] = node.args as [Expression];
		this.visit(tuple);
		const column = this.find(tuple);
		if (!column) return [];
		const { type } = column;
		if (!isTuple(type)) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Function untuple expect tuple argument, got ${type.name}`);
		return type.elements.map((_, i) => {
			const position: Literal = { kind: "literal", value: { type: "uint64", value: BigInt(i + 1) } };
			this.visit(position);
			const element: FunctionCall = { kind: "function", name: "tuple_element", args: [tuple, position] };
			if (node.alias) element.alias = `${node.alias}.${i + 1}`;
			const name = columnName(element);
			if (!this.#has(name)) {
				this.#addFunction(getFunction("tuple_element", this.context), [this.nameOf(tuple), this.nameOf(position)], name);
			}
			return element;
		});
	}

	#visitFunction(node: FunctionCall): void {
		const { onlyConstants } = this.#options;
		const name = columnName(node);
		if (this.#has(name)) return;
		switch (node.name) {
			case "lambda":
				throw new DbError("UNEXPECTED_EXPRESSION", "Unexpected lambda expression");
			case "array_join": {
				if (node.args.length !== 1) throw new DbError("TYPE_MISMATCH", "array_join requires exactly 1 argument");
				this.visit(node.args[0]!);
				// A key of `GROUP BY` that is the same constant counts, since it is empty in rows of other grouping sets.
				if (!onlyConstants) this.#addArrayJoin(this.#arrayName(node.args[0]!), name);
				return;
			}
			case "grouping":
				this.#visitGrouping(node, name);
				return;
			case "emit_version":
				if (node.args.length > 0) throw new DbError("TYPE_MISMATCH", "emit_version requires can't have argument");
				this.#publish(0, this.#levels[0]!.dag.addInput(EMIT_VERSION_COLUMN, types.int64));
				return;
		}

		let set: PreparedSet | undefined;
		if (isInCall(node)) {
			const [left] = node.args as [Expression];
			this.visit(left);
			set = this.#findSet(node);
			if (!set) {
				if (!onlyConstants) {
					const argument = this.nameOf(left);
					this.#addFunction(getFunction(`${node.name}_ignore_set`, this.context), [argument, argument], name);
				}
				return;
			}
		}
		if (node.name === "index_hint") {
			if (!onlyConstants) this.#addFunction(this.#indexHint(node), [], name);
			return;
		}
		if (this.#waitsForWindow(node) || isAggregateCall(node, this.context)) return;

		const definition = getFunction(node.name, this.context);
		const args = this.#visitArguments(node, set);
		if (!args) return;
		if (node.args.some(isLambda) && !onlyConstants) this.#visitLambdas(node, definition, args);
		// The arguments may have been changed by `untuple`, and the name with them.
		if (args.every((arg) => arg.name !== undefined && (!onlyConstants || this.#has(arg.name)))) {
			this.#addFunction(
				definition,
				args.map((arg) => arg.name!),
				columnName(node),
			);
		}
	}

	#visitGrouping(node: FunctionCall, name: string): void {
		const { args } = node;
		if (args.length === 0) throw new DbError("TOO_FEW_ARGUMENTS_FOR_FUNCTION", "Function GROUPING expects at least one argument");
		if (args.length > 64) {
			throw new DbError("TOO_MANY_ARGUMENTS_FOR_FUNCTION", `Function GROUPING can have up to 64 arguments, but ${args.length} provided`);
		}
		const { grouping } = this.#options;
		const positions = args.map((arg) => {
			const position = grouping?.keys.indexOf(columnName(arg)) ?? -1;
			if (position >= 0) return position;
			throw new DbError("BAD_ARGUMENTS", `Argument of GROUPING function ${columnName(arg)} is not a part of GROUP BY clause`);
		});
		const standard = this.context.settings.bool("force_grouping_standard_compatibility");
		const definition = groupingFunction(grouping!, positions, standard);
		this.#addFunction(definition, grouping!.kind === "ordinary" ? [] : [GROUPING_SET_COLUMN], name);
	}

	/** Looks after window functions and everything that needs their results. Returns true if the call cannot be computed yet. */
	#waitsForWindow(node: FunctionCall): boolean {
		if (isWindowCall(node)) {
			if (node.window) {
				this.visitAll(node.window.partitionBy ?? []);
				for (const { expression } of node.window.orderBy ?? []) this.visit(expression);
			}
			for (const arg of node.args) this.visit(arg);
			if (this.#mayDependOnWindow) this.#sawWindow = true;
			return true;
		}
		if (node.afterWindow) {
			this.#mayDependOnWindow = true;
			for (const arg of node.args) {
				this.#sawWindow = false;
				if (!isLambda(arg)) this.visit(arg);
			}
			this.#mayDependOnWindow = false;
			return !this.#options.withWindowFunctions;
		}
		if (this.#mayDependOnWindow) {
			let found = false;
			for (const arg of node.args) {
				this.#sawWindow = false;
				if (!isLambda(arg)) this.visit(arg);
				found ||= this.#sawWindow;
			}
			this.#sawWindow = found;
			return found && !this.#options.withWindowFunctions;
		}
		return false;
	}

	/** Names and types of the arguments; lambdas have no name yet. Undefined if an argument is not constant and only constants are wanted. */
	#visitArguments(node: FunctionCall, set: PreparedSet | undefined): CallArgument[] | undefined {
		const args: CallArgument[] = [];
		const take = (child: Expression): boolean => {
			const column = this.find(child);
			if (column) args.push({ name: column.name, type: column.type });
			return column !== undefined;
		};
		let complete = true;
		for (let i = 0; i < node.args.length; i++) {
			const child = node.args[i]!;
			if (isLambda(child)) {
				if (child.args.length !== 2) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "lambda requires two arguments");
				const [parameters] = child.args;
				if (parameters!.kind !== "function" || parameters!.name !== "tuple_cast") {
					throw new DbError("TYPE_MISMATCH", "First argument of lambda must be a tuple");
				}
				args.push({ name: undefined, type: new FunctionType(new Array(parameters!.args.length).fill(undefined)) });
			} else if (child.kind === "function" && child.name === "untuple") {
				const elements = this.#untuple(child);
				if (elements.length === 0) continue;
				for (const element of elements) complete = take(element) && complete;
				node.args.splice(i, 1, ...elements);
				i += elements.length - 1;
			} else if (set && i === 1) {
				const name = set.future ? this.nameOf(child) : this.#uniqueName("__set");
				if (!this.#has(name)) this.#addConstant(name, types.set, new ColumnSet(set, 1, set.future));
				args.push({ name, type: types.set });
			} else if (i === 0 && child.kind === "identifier" && child.isTable && takesTableName(node.name)) {
				const [table, database = this.context.currentDatabase] = [...child.parts].reverse() as [string, string?];
				const name = this.#uniqueName(`__${node.name}`);
				this.#addConstant(name, types.string, types.string.columnOf([`${database}.${table}`]));
				args.push({ name, type: types.string });
			} else if (child.kind === "parameter" && this.#options.parameterizedView) {
				const type = makeType(parseTypeNode(child.type));
				if (!this.#has(child.name)) this.#publish(0, this.#levels[0]!.dag.addInput(child.name, type));
				args.push({ name: child.name, type });
			} else {
				this.visit(child);
				complete = take(child) && complete;
			}
		}
		return complete ? args : undefined;
	}

	/** Finds out the types of the parameters of all lambdas and adds the lambdas as functions of what they capture. */
	#visitLambdas(node: FunctionCall, definition: FunctionDefinition, args: CallArgument[]): void {
		const known = args.map(({ name, type }) => (name === undefined ? undefined : type));
		const counts = args.map(({ type }) => (type instanceof FunctionType ? type.argumentTypes.length : 0));
		if (!definition.lambdaParameters) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Function ${definition.name} can't have lambda-expressions as arguments`);
		}
		const parameterTypes = definition.lambdaParameters(known, counts);
		node.args.forEach((child, i) => {
			if (!isLambda(child)) return;
			const names = lambdaParameters(child);
			const parameters = names.map((parameter, j): NameAndType => {
				if (parameter.kind !== "identifier") {
					throw new DbError("TYPE_MISMATCH", "lambda argument declarations must be identifiers");
				}
				const type = parameterTypes[i]?.[j];
				if (!type) {
					throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Function ${definition.name} can't have lambda-expressions as arguments`);
				}
				return { name: parameter.parts.join("."), type };
			});
			const [, body] = child.args as [Expression, Expression];
			const dag = this.#inLambda(parameters, () => this.visit(body));
			const result = this.nameOf(body);
			dag.keepOutputs([result]);
			dag.removeUnused();
			const own = new Set(parameters.map((parameter) => parameter.name));
			const captured = dag.inputs.filter((input) => !own.has(input.name));
			const type = new FunctionType(
				parameters.map((parameter) => parameter.type),
				dag.outputs[0]!.type,
			);
			const name = this.#uniqueName("__lambda");
			this.#addFunction(
				lambdaFunction(dag, parameters, captured, name, type),
				captured.map((input) => input.name),
				name,
			);
			args[i] = { name, type };
		});
	}

	/** Runs `work` in the scope of a lambda and gives the graph that came out of it. */
	#inLambda(parameters: readonly NameAndType[], work: () => void): ActionsDag {
		const outer = this.#last;
		const dag = new ActionsDag(this.context);
		const index = new Map<string, ActionNode>();
		const add = ({ name, type, constant }: NameAndType): void => {
			if (index.has(name)) return;
			const input = dag.addInput(name, type, constant);
			index.set(name, input);
			dag.outputs.push(input);
		};
		parameters.forEach(add);
		outer.dag.outputs.forEach(add);
		this.#levels.push({ dag, index, parameters: new Set(parameters.map((parameter) => parameter.name)) });
		try {
			work();
		} finally {
			this.#levels.pop();
		}
		return dag;
	}

	#indexHint(node: FunctionCall): IndexHint {
		const dag = new ActionsDag(this.context, this.#options.sourceColumns);
		const builder = new ExpressionBuilder(dag, this.#options);
		builder.visitAll(node.args);
		dag.project(node.args.map((arg) => [builder.nameOf(arg), ""]));
		return {
			name: "index_hint",
			ownNulls: true,
			foldable: false,
			returnType: () => types.uint8,
			execute: (_args, type, rows) => new ColumnConst(type.columnOf([1]), rows),
			actions: dag,
		};
	}

	/** The set of an `IN`. Undefined if the values are not to be computed here. */
	#findSet(node: FunctionCall): PreparedSet | undefined {
		const { sets, parameterizedView, noSubqueries } = this.#options;
		if (!sets || (parameterizedView && hasParameters(node))) return undefined;
		const [left, right] = node.args as [Expression, Expression];
		if (isRowSource(right)) {
			if (noSubqueries) return undefined;
			const set = sets.find(setKey(right));
			if (!set) throw new DbError("LOGICAL_ERROR", `Set for ${formatNode(right)} was not prepared`);
			set.used = true;
			return set;
		}
		const column = this.#last.index.get(this.nameOf(left));
		return column && this.#listSet(column.type, right, sets);
	}

	/** Makes a set of the values in brackets on the right of `IN`. */
	#listSet(leftType: DataType, right: Expression, sets: PreparedSets): PreparedSet {
		const { settings } = this.context;
		const transformNull = settings.bool("transform_null_in");
		const several = isTuple(leftType) && leftType.elements.length !== 1;
		const elementTypes = several ? leftType.elements : [leftType];
		const key = setKey(right);
		const known = sets.findList(key, setElementTypes(elementTypes, transformNull));
		if (known) return known;
		const targets = elementTypes.map(removeLowCardinality);
		const elements = isListCall(right) ? this.#writtenElements(leftType, right) : this.#constantElements(leftType, right);
		const builders = targets.map((type) => type.builder(elements.length));
		const nullable = targets.map((type) => transformNull && type.id === "nullable");
		for (const element of elements) {
			let parts: readonly Element[] = [element];
			if (several) {
				parts = element.parts("type");
				if (parts.length !== targets.length) {
					throw new DbError("INCORRECT_ELEMENT_OF_SET", `Incorrect size of tuple in set: ${parts.length} instead of ${targets.length}`);
				}
			}
			const values: Value[] = [];
			for (const [i, part] of parts.entries()) {
				const value = part.convert(targets[i]!);
				// A value that the type cannot hold is not equal to anything, and the ones after it do not matter.
				if (value === null && !nullable[i]) break;
				values.push(value);
			}
			if (values.length < parts.length) continue;
			values.forEach((value, i) => {
				builders[i]!.append(value);
			});
		}
		const set = PreparedSet.ofValues(
			key,
			builders.map((builder) => builder.finish()),
			targets,
			settings,
		);
		sets.addList(key, set);
		return set;
	}

	/** The values of a list that is one constant, such as `(1, 2)`, or of a function that gives one. */
	#constantElements(leftType: DataType, right: Expression): readonly Element[] {
		let type: DataType;
		let whole: Element;
		let inner: () => readonly Element[] | undefined;
		if (right.kind === "literal") {
			const { value: literal } = right;
			type = literalType(literal);
			whole = literalElement(literal);
			inner = () => (literal.type === "tuple" || literal.type === "array" ? literal.value.map(literalElement) : undefined);
		} else {
			const result = evaluateSync(right, this.context);
			type = result.type;
			whole = valueElement(result, false);
			inner = () => {
				if (!isTuple(type) && !isArray(type)) return undefined;
				const { elements, nested } = type as Partial<TupleType & ArrayType>;
				return (result.value as Value[]).map((value, i) => valueElement({ value, type: nested ?? elements![i]! }, false));
			};
		}
		const depth = typeDepth(leftType);
		const rightDepth = typeDepth(type);
		const list = depth === rightDepth ? [whole] : depth + 1 === rightDepth ? inner() : undefined;
		if (list) return list;
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Unsupported value type at the right-side of IN: ${type.name}.`);
	}

	/** The values of a list whose elements are expressions of their own. */
	#writtenElements(leftType: DataType, right: FunctionCall): readonly Element[] {
		const [first] = right.args;
		const rightType = first ? undefined : evaluateSync(right, this.context).type;
		const depth = typeDepth(leftType);
		const rightDepth = first ? 1 + typeDepth(this.#constantType(first)) : typeDepth(rightType!);
		if (depth !== rightDepth && depth + 1 !== rightDepth) {
			const name = first ? `tuple(${this.#constantType(first).name})` : rightType!.name;
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Invalid types for IN function: ${leftType.name} and ${name}.`);
		}
		const list = depth === rightDepth ? [right] : right.args;
		return list.map((element) => this.#writtenElement(element));
	}

	#constantType(node: Expression): DataType {
		return node.kind === "literal" ? literalType(node.value) : evaluateSync(node, this.context).type;
	}

	#writtenElement(node: Expression): Element {
		if (node.kind === "literal") return literalElement(node.value);
		if (node.kind !== "function") {
			throw new DbError("INCORRECT_ELEMENT_OF_SET", "Incorrect element of set. Must be literal or constant expression.");
		}
		return {
			convert: (type) => valueElement(evaluateSync(node, this.context), true).convert(type),
			parts: () => {
				if (node.name === "tuple_cast") return node.args.map((arg) => this.#writtenElement(arg));
				return valueElement(evaluateSync(node, this.context), true).parts("set");
			},
		};
	}
}

interface CallArgument {
	readonly name: string | undefined;
	readonly type: DataType;
}

const isLambda = (node: Expression): node is FunctionCall & { name: "lambda" } => node.kind === "function" && node.name === "lambda";

const takesTableName = (name: string): boolean =>
	name.startsWith("join_get") || name.startsWith("dict_get") || name === "dict_has" || name === "dict_is_in";

function hasParameters(node: Expression): boolean {
	let found = false;
	walk(node, (child) => {
		found ||= child.kind === "parameter";
	});
	return found;
}

/**
 * Computes some expressions over columns. They must have been rewritten before, so that aliases and the like are gone.
 * `aliases` names the results by their aliases; `project` leaves out everything else.
 */
export function buildExpressions(
	list: readonly Expression[],
	columns: Header,
	context: FunctionContext,
	options: ExpressionOptions & { aliases?: boolean; project?: boolean } = {},
): ActionsDag {
	const dag = new ActionsDag(context, columns);
	const builder = new ExpressionBuilder(dag, { sourceColumns: columns, ...options });
	const nodes = [...list];
	builder.visitAll(nodes);
	const names = nodes.map(
		(node) => [builder.nameOf(node), (options.aliases && "alias" in node && node.alias) || columnName(node)] as const,
	);
	if (options.project) dag.project(names);
	else {
		const wanted = new Set(columns.map(({ name }) => name));
		for (const [name, alias] of names) {
			if (alias !== name && !dag.find(alias)) dag.outputs.push(dag.addAlias(dag.get(name), alias));
			wanted.add(alias);
		}
		dag.outputs = dag.outputs.filter((node, i) => wanted.has(node.name) && dag.outputs.findIndex(({ name }) => name === node.name) === i);
		dag.removeUnused();
	}
	return dag;
}
