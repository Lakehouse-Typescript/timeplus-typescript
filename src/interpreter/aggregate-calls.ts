import { aggregateCombinators, findAggregateFamily, getAggregateFunction, valueParameter } from "../aggregates/index.ts";
import type { Value } from "../columns/index.ts";
import type { Header } from "../common/block.ts";
import { DbError, toDbError } from "../common/errors.ts";
import type { FunctionContext } from "../functions/function.ts";
import {
	cloneNode,
	type Expression,
	type FunctionCall,
	type OrderByElement,
	type WindowBound,
	type WindowDefinition,
} from "../parser/ast.ts";
import { columnName, formatNode } from "../parser/index.ts";
import type {
	AggregateDescription,
	FrameOffset,
	SortColumn,
	SortDescription,
	WindowDescription,
	WindowFrame,
	WindowFunctionDescription,
} from "../processors/descriptions.ts";
import type { DataType } from "../types/index.ts";
import { ActionsDag } from "./actions.ts";
import { evaluateSync } from "./constant.ts";
import { ExpressionBuilder, type ExpressionOptions } from "./expression.ts";

/** Which arguments of `quantile(x, 0.9)` are parameters, so that it means `quantile(0.9)(x)`. Counted from the start of the arguments. */
interface ParameterRange {
	readonly start: number;
	readonly end?: number;
	/** Arguments behind the parameters stay arguments. Without this they are dropped. */
	readonly keepsRest?: boolean;
}

/** Names of functions that end like a combinator but are not made with one. */
const wholeNames = new Set([
	"group_array",
	"group_uniq_array",
	"group_array_last_array",
	"group_array_sorted_state",
	"group_array_sorted_merge",
]);
const combinatorSuffixes = aggregateCombinators().map(({ name }) => name);

function findParameters(name: string, count: number): ParameterRange | undefined {
	const fail = (requires: string): never => {
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Aggregate function ${name} requires ${requires}`);
	};
	const check = (least: number, most: number): void => {
		if (count < least || count > most) fail(`${least} to ${most} arguments.`);
	};
	const failCount = (allowed: string): never => {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			`Incorrect number of parameters for aggregate function ${name}, should be ${allowed}, got: 0`,
		);
	};
	switch (name) {
		case "min_k":
		case "max_k":
		case "__min_k_retract":
		case "__max_k_retract":
			if (count < 2) fail("at least two arguments.");
			return { start: 1, end: 2, keepsRest: true };
		case "top_k":
		case "top_k_exact":
			check(2, 4);
			return { start: 1 };
		case "top_k_weighted":
		case "top_k_exact_weighted":
			check(3, 5);
			return { start: 2 };
		case "approx_top_k":
		case "approx_top_k_count":
			check(2, 3);
			return { start: 1 };
		case "approx_top_k_sum":
			check(3, 4);
			return { start: 2 };
		case "stochastic_linear_regression_state":
		case "stochastic_logistic_regression_state":
			if (count < 5) fail("four arguments and at least 1 feature column");
			return { start: 0, end: 4, keepsRest: true };
		case "largest_triangle_three_buckets":
		case "lttb":
			if (count !== 3) fail("3 arguments");
			return { start: 2 };
		case "group_array":
		case "group_uniq_array":
			return count === 2 ? { start: 1 } : undefined;
		case "__group_array_retract":
		case "__group_uniq_array_retract":
			return count === 3 ? { start: 1, end: 2, keepsRest: true } : undefined;
		case "group_concat":
			if (count > 3 || count < 1) failCount("0, 1 or 2");
			return { start: 1 };
		case "__group_array_sorted_retract":
			if (count !== 3) fail("3 arguments");
			return { start: 1, end: 2, keepsRest: true };
		case "group_array_sample":
			if (count > 3 || count < 2) failCount("1 or 2");
			return { start: 1 };
		case "histogram":
			if (count !== 2) fail("exactly two arguments");
			return { start: 1 };
	}
	if (name.startsWith("quantile")) return { start: /(?:deterministic|weighted)$/.test(name) ? 2 : 1 };
	if (name.startsWith("group_array_last") || name.startsWith("group_array_sorted")) {
		if (count !== 2) fail("2 arguments");
		return { start: 1 };
	}
	return undefined;
}

/** The values of the first brackets of `quantile(0.9)(x)`. */
export function aggregateParameters(list: readonly Expression[], context: FunctionContext): Value[] {
	if (list.length === 0) throw new DbError("BAD_ARGUMENTS", "Parameters list to aggregate functions cannot be empty");
	return list.map((node) => {
		try {
			const { value, type } = evaluateSync(node, context);
			return valueParameter(value, type);
		} catch (error) {
			if (toDbError(error).codeName !== "BAD_ARGUMENTS") throw error;
			throw new DbError(
				"PARAMETERS_TO_AGGREGATE_FUNCTIONS_MUST_BE_LITERALS",
				`Parameters to aggregate functions must be literals. Got parameter '${formatNode(node)}'`,
			);
		}
	});
}

/** Finds the aggregate function of a call. `argumentTypes` are the types of all that stands in its last brackets. */
function resolveCall(
	node: FunctionCall,
	argumentTypes: readonly DataType[],
	context: FunctionContext,
	changelog: boolean,
): Omit<WindowFunctionDescription, "family"> {
	const { name } = node;
	let parameters = node.parameters ? aggregateParameters(node.parameters, context) : [];
	let args = node.args.map((arg, i) => ({ name: columnName(arg), type: argumentTypes[i]! }));
	if (parameters.length === 0 && args.length > 0 && (wholeNames.has(name) || !combinatorSuffixes.some((suffix) => name.endsWith(suffix)))) {
		const range = findParameters(name, args.length);
		if (range) {
			const written = node.args.slice(range.start, range.end);
			if (written.length > 0) parameters = aggregateParameters(written, context);
			args = [...args.slice(0, range.start), ...(range.keepsRest ? args.slice(range.end) : [])];
		}
	}
	const types = args.map(({ type }) => type);
	return {
		name: columnName(node),
		function: getAggregateFunction(name, types, parameters, context.settings, {
			changelog,
			findUserDefined: (...call) => context.services?.userFunctions?.findAggregate(...call, changelog, context),
		}),
		parameters,
		arguments: args.map((arg) => arg.name),
		argumentTypes: types,
	};
}

/** Describes the aggregate functions of a query. Adds their arguments to `dag`. */
export function describeAggregates(
	calls: readonly FunctionCall[],
	dag: ActionsDag,
	options: ExpressionOptions,
	changelog: boolean,
): AggregateDescription[] {
	return calls.map((node) => {
		const builder = new ExpressionBuilder(dag, options);
		builder.visitAll(node.args);
		const argumentTypes = node.args.map((arg) => {
			const name = columnName(arg);
			const found = dag.find(name);
			if (found) return found.type;
			throw new DbError("UNKNOWN_IDENTIFIER", `Unknown identifier '${name}' in aggregate function '${formatNode(node)}'`);
		});
		const { name, function: call, parameters, arguments: args } = resolveCall(node, argumentTypes, dag.context, changelog);
		return { name, function: call, parameters, arguments: args };
	});
}

type MutableWindow = Omit<WindowDescription, "functions"> & { readonly functions: WindowFunctionDescription[] };

const defaultFrame: WindowFrame = {
	isDefault: true,
	type: "range",
	begin: "unbounded",
	beginPreceding: true,
	end: "current",
	endPreceding: false,
};

function describeFrame({ frame }: WindowDefinition, context: FunctionContext): WindowFrame {
	if (!frame) return defaultFrame;
	const offsetOf = ({ offset }: WindowBound): FrameOffset => {
		const { value, type } = evaluateSync(offset!, context);
		return { value, type };
	};
	const { type, begin, end } = frame;
	return {
		isDefault: false,
		type,
		begin: begin.type,
		...(begin.type === "offset" && { beginOffset: offsetOf(begin) }),
		beginPreceding: begin.preceding,
		end: end.type,
		...(end.type === "offset" && { endOffset: offsetOf(end) }),
		endPreceding: end.preceding,
	};
}

/** Where values and nulls go for an element of `ORDER BY`. */
export function sortDirections({ descending, nullsLast }: OrderByElement): Pick<SortColumn, "direction" | "nullsDirection"> {
	const direction = descending ? -1 : 1;
	return { direction, nullsDirection: nullsLast === undefined ? direction : nullsLast ? 1 : -1 };
}

/** Collects the windows of a query, by name in the order of their names. */
class WindowCollector {
	readonly windows = new Map<string, MutableWindow>();
	readonly #columns: Header;
	readonly #context: FunctionContext;
	readonly #options: ExpressionOptions;

	constructor(columns: Header, context: FunctionContext, options: ExpressionOptions) {
		this.#columns = columns;
		this.#context = context;
		this.#options = options;
	}

	/** Makes sure that an expression can be computed at all. */
	#check(node: Expression): void {
		new ExpressionBuilder(new ActionsDag(this.#context, this.#columns), this.#options).visit(cloneNode(node));
	}

	describe(name: string, definition: WindowDefinition): MutableWindow {
		const { parentName } = definition;
		const text = (): string => formatNode(definition);
		const fail = (message: string): never => {
			throw new DbError("BAD_ARGUMENTS", message);
		};
		let partitionBy: SortDescription = [];
		let orderBy: SortDescription = [];
		if (parentName) {
			const parent = this.windows.get(parentName);
			if (!parent) return fail(`Window definition '${text()}' references an unknown window '${parentName}'`);
			({ partitionBy, orderBy } = parent);
			if (definition.partitionBy) fail(`Derived window definition '${text()}' is not allowed to override PARTITION BY`);
			if (definition.orderBy && orderBy.length > 0) {
				fail(`Derived window definition '${text()}' is not allowed to override a non-empty ORDER BY`);
			}
			if (!parent.frame.isDefault) {
				fail(`Parent window '${parentName}' is not allowed to define a frame: while processing derived window definition '${text()}'`);
			}
		}
		if (definition.partitionBy) {
			partitionBy = definition.partitionBy.map((node): SortColumn => {
				this.#check(node);
				return { name: columnName(node), direction: 1, nullsDirection: 1 };
			});
		}
		if (definition.orderBy) {
			orderBy = definition.orderBy.map((element): SortColumn => {
				this.#check(element.expression);
				return { name: columnName(element.expression), ...sortDirections(element) };
			});
		}
		if (definition.frame?.type === "groups") {
			throw new DbError("NOT_IMPLEMENTED", `Window frame 'GROUPS' is not implemented (while processing '${text()}')`);
		}
		const frame = describeFrame(definition, this.#context);
		return { name, partitionBy, orderBy, fullSort: [...partitionBy, ...orderBy], frame, functions: [] };
	}

	define(name: string, definition: WindowDefinition): void {
		if (this.windows.has(name)) throw new DbError("BAD_ARGUMENTS", `Window '${name}' is defined twice in the WINDOW clause`);
		this.windows.set(name, this.describe(name, definition));
	}

	/** The window of a call, which is made if it is written there. */
	of(node: FunctionCall): MutableWindow {
		if (node.windowName) {
			const found = this.windows.get(node.windowName);
			if (found) return found;
			throw new DbError("UNKNOWN_IDENTIFIER", `Window '${node.windowName}' is not defined (referenced by '${formatNode(node)}')`);
		}
		const name = formatNode(node.window!);
		const known = this.windows.get(name);
		if (known) return known;
		const window = this.describe(name, node.window!);
		this.windows.set(name, window);
		return window;
	}
}

/**
 * Describes all windows of a query with the functions that use them, in the order of their names.
 * `columns` are those before the window functions, and `dag` gets the arguments of the functions.
 */
export function describeWindows(
	defined: readonly { readonly name: string; readonly definition: WindowDefinition }[],
	calls: readonly FunctionCall[],
	columns: Header,
	dag: ActionsDag,
	options: ExpressionOptions,
	changelog: boolean,
): WindowDescription[] {
	const { context } = dag;
	const collector = new WindowCollector(columns, context, options);
	for (const { name, definition } of defined) collector.define(name, definition);
	for (const node of calls) {
		new ExpressionBuilder(dag, options).visit(cloneNode(node));
		const argumentTypes = node.args.map((arg) => {
			const name = columnName(arg);
			const found = dag.find(name);
			if (found) return found.type;
			throw new DbError("UNKNOWN_IDENTIFIER", `Unknown identifier '${name}' in window function '${formatNode(node)}'`);
		});
		const call = resolveCall(node, argumentTypes, context, changelog);
		collector.of(node).functions.push({ ...call, family: findAggregateFamily(node.name) });
	}
	return [...collector.windows.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
