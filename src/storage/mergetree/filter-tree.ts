import type { Column, Value } from "../../columns/index.ts";
import { type FunctionDefinition, findFunction } from "../../functions/function.ts";
import type { ActionNode } from "../../interpreter/actions.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { isIndexHint } from "../../interpreter/expression.ts";
import { startPlan } from "../../interpreter/run-query.ts";
import { type PreparedSet, setOf } from "../../interpreter/set.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { CreatingSetStep } from "../../processors/steps/index.ts";
import { type DataType, isDecimal, isFloat, isInteger, removeNullable } from "../../types/index.ts";
import { printValue } from "./fields.ts";

/** A part of the condition of a query, without aliases and with names that match those of keys and indexes. */
export interface FilterNode {
	readonly kind: "column" | "constant" | "set" | "function" | "array_join";
	readonly name: string;
	readonly type: DataType;
	/** One row, if the value is known. */
	readonly constant?: Column | undefined;
	readonly set?: PreparedSet | undefined;
	/** The set as an argument of a function. */
	readonly setColumn?: Column | undefined;
	readonly definition?: FunctionDefinition | undefined;
	/** Name of the function. */
	readonly function?: string | undefined;
	readonly args: readonly FilterNode[];
}

const inverse = new Map<string, string>(
	(
		[
			["equals", "not_equals"],
			["less", "greater_or_equals"],
			["greater", "less_or_equals"],
			["in", "not_in"],
			["global_in", "global_not_in"],
			["null_in", "not_null_in"],
			["is_null", "is_not_null"],
			["like", "not_like"],
			["ilike", "not_ilike"],
			["empty", "not_empty"],
			["and", "or"],
		] as const
	).flatMap(([a, b]) => [
		[a, b],
		[b, a],
	]),
);

/** Parts of a query that say the same get the same name. */
function functionNode(definition: FunctionDefinition, name: string, type: DataType, args: readonly FilterNode[]): FilterNode {
	return { kind: "function", name: `${name}(${args.map((arg) => arg.name).join(", ")})`, type, definition, function: name, args };
}

/** Turns an expression into a {@link FilterNode}. */
export function filterNode(node: ActionNode): FilterNode {
	const { type } = node;
	switch (node.kind) {
		case "alias":
			return filterNode(node.children[0]!);
		case "input":
			return { kind: "column", name: node.name, type, args: [] };
		case "constant": {
			const set = setOf(node.constant);
			if (set) return { kind: "set", name: node.name, type, set, setColumn: node.constant, args: [] };
			return { kind: "constant", name: printValue(node.constant!.get(0), type), type, constant: node.constant, args: [] };
		}
		case "array_join": {
			const arg = filterNode(node.children[0]!);
			return { kind: "array_join", name: `array_join(${arg.name})`, type, args: [arg] };
		}
		case "function": {
			const definition = node.function!;
			const children = isIndexHint(definition) ? definition.actions.outputs : node.children;
			const result = functionNode(definition, definition.name, type, children.map(filterNode));
			return node.constant ? { ...result, constant: node.constant } : result;
		}
	}
}

/**
 * Moves each `not` as far inside as it goes, and leaves `materialize` out. Conditions on keys are widened when they are taken over
 * from the column to a function of it, which would be wrong below a `not`.
 */
export function pushInversion(node: FilterNode, inverted = false): FilterNode {
	const { function: name, type, definition } = node;
	if (node.kind === "function") {
		if (name === "not") return pushInversion(node.args[0]!, !inverted);
		if (name === "materialize") return pushInversion(node.args[0]!, inverted);
		const isJunction = name === "and" || name === "or";
		if (name === "index_hint" || (inverted && isJunction)) {
			const args = node.args.map((arg) => pushInversion(arg, inverted));
			const other = name === "index_hint" ? name : inverse.get(name)!;
			return functionNode(other === name ? definition! : findFunction(other)!, other, type, args);
		}
		const args = node.args.map((arg) => pushInversion(arg));
		const opposite = isJunction ? undefined : inverse.get(name!);
		if (inverted && opposite) return functionNode(findFunction(opposite)!, opposite, type, args);
		const same = { ...functionNode(definition!, name!, type, args), constant: node.constant };
		return inverted ? functionNode(findFunction("not")!, "not", type, [same]) : same;
	}
	if (node.kind === "array_join") {
		const arg = pushInversion(node.args[0]!);
		node = { ...node, name: `array_join(${arg.name})`, args: [arg] };
	}
	return inverted ? functionNode(findFunction("not")!, "not", type, [node]) : node;
}

/** Name of an expression with `modulo` as partition keys have it, whose results are signed in another way. */
export function legacyModuloName(node: FilterNode): string {
	if (node.kind !== "function" && node.kind !== "array_join") return node.name;
	const name = node.function === "modulo" ? "module_legacy" : (node.function ?? "array_join");
	return `${name}(${node.args.map(legacyModuloName).join(", ")})`;
}

/** The value of a constant. Its type is not nullable unless it is null. */
export function constantOf(node: FilterNode): { readonly value: Value; readonly type: DataType } | undefined {
	if (!node.constant) return undefined;
	const value = node.constant.get(0);
	return { value, type: value === null ? node.type : removeNullable(node.type) };
}

/** Truth of a constant number; undefined for constants of other kinds. */
export function constantTruth(node: FilterNode): boolean | undefined {
	const constant = constantOf(node);
	if (!constant || constant.value === null) return undefined;
	const { type, value } = constant;
	const isNumber = (isInteger(type) && !isWide(type)) || isFloat(type) || type.id === "bool" || type.id.startsWith("date");
	if (!isNumber || isDecimal(type) || type.id === "datetime64") return undefined;
	return Number(value) !== 0;
}

const isWide = (type: DataType): boolean => /(128|256)$/.test(type.id);

/** Two bits: whether a condition can be true for some row, and whether it can be false for some. */
export type Outcome = number;
export const CAN_BE_TRUE = 1;
export const CAN_BE_FALSE = 2;
export const ANYTHING = CAN_BE_TRUE | CAN_BE_FALSE;

export const outcome = (canBeTrue: boolean, canBeFalse: boolean): Outcome =>
	(canBeTrue ? CAN_BE_TRUE : 0) | (canBeFalse ? CAN_BE_FALSE : 0);
export const invert = (value: Outcome): Outcome => ((value & 1) << 1) | (value >> 1);
const both = (a: Outcome, b: Outcome): Outcome => (a & b & CAN_BE_TRUE) | ((a | b) & CAN_BE_FALSE);
const either = (a: Outcome, b: Outcome): Outcome => ((a | b) & CAN_BE_TRUE) | (a & b & CAN_BE_FALSE);

/** A condition as an index sees it: what it can judge, put together by `and`, `or` and `not`. */
export type Condition<Atom> =
	| { readonly kind: "atom"; readonly atom: Atom }
	| { readonly kind: "unknown" }
	| { readonly kind: "always"; readonly value: boolean }
	| { readonly kind: "not"; readonly arg: Condition<Atom> }
	| { readonly kind: "and" | "or"; readonly left: Condition<Atom>; readonly right: Condition<Atom> };

export const unknown: Condition<never> = { kind: "unknown" };

/** Builds a condition. `extract` gives an atom, true or false, or nothing if the index cannot say anything about a part. */
export function buildCondition<Atom>(node: FilterNode, extract: (node: FilterNode) => Atom | boolean | undefined): Condition<Atom> {
	const { function: name, args } = node;
	if (name === "not" && args.length === 1) return { kind: "not", arg: buildCondition(args[0]!, extract) };
	if ((name === "and" || name === "or" || name === "index_hint") && args.length > 0) {
		const kind = name === "or" ? "or" : "and";
		return args.map((arg) => buildCondition(arg, extract)).reduce((left, right) => ({ kind, left, right }));
	}
	const atom = extract(node);
	if (atom === undefined) return unknown;
	return typeof atom === "boolean" ? { kind: "always", value: atom } : { kind: "atom", atom };
}

export function judge<Atom>(condition: Condition<Atom>, check: (atom: Atom) => Outcome): Outcome {
	switch (condition.kind) {
		case "atom":
			return check(condition.atom);
		case "unknown":
			return ANYTHING;
		case "always":
			return condition.value ? CAN_BE_TRUE : CAN_BE_FALSE;
		case "not":
			return invert(judge(condition.arg, check));
		case "and":
			return both(judge(condition.left, check), judge(condition.right, check));
		case "or":
			return either(judge(condition.left, check), judge(condition.right, check));
	}
}

/** True if a condition cannot leave out anything. */
export function isUseless(condition: Condition<unknown>): boolean {
	switch (condition.kind) {
		case "atom":
			return false;
		case "unknown":
			return true;
		case "always":
			return condition.value;
		case "not":
			return isUseless(condition.arg);
		case "and":
			return isUseless(condition.left) && isUseless(condition.right);
		case "or":
			return isUseless(condition.left) || isUseless(condition.right);
	}
}

export function atomsOf<Atom>(condition: Condition<Atom>): Atom[] {
	if (condition.kind === "atom") return [condition.atom];
	if (condition.kind === "not") return atomsOf(condition.arg);
	return condition.kind === "and" || condition.kind === "or" ? [...atomsOf(condition.left), ...atomsOf(condition.right)] : [];
}

/** Runs the subquery behind an `IN` now. */
export async function fillSet(step: PlanStep, target: PreparedSet, context: QueryContext): Promise<void> {
	const run = await startPlan(new CreatingSetStep(step, target), context);
	try {
		while (await run.next());
	} finally {
		run.close();
	}
}

/** Sets of a query whose values indexes look at. They may have to be filled first. */
export class IndexSets {
	readonly #context: QueryContext;
	readonly #known = new Map<PreparedSet, PreparedSet | undefined>();
	readonly #missing = new Set<PreparedSet>();
	readonly #fills: boolean;

	/** Without `fills` only sets are used that have their values already. */
	constructor(context: QueryContext, fills = true) {
		this.#context = context;
		this.#fills = fills;
	}

	/** The set with its values in columns, if they can be had. */
	get(set: PreparedSet): PreparedSet | undefined {
		if (!this.#known.has(set)) this.#missing.add(set);
		return this.#known.get(set);
	}

	/** Builds something that needs sets. It is built again after sets were filled that it asked for. */
	async build<Result>(make: () => Result): Promise<Result> {
		for (;;) {
			this.#missing.clear();
			const result = make();
			if (this.#missing.size === 0) return result;
			for (const set of [...this.#missing]) {
				if (!this.#fills && !set.ready) {
					this.#known.set(set, undefined);
					continue;
				}
				const filled = await set.forIndex(this.#context.settings, (step, target) => fillSet(step, target, this.#context));
				this.#known.set(set, filled);
			}
		}
	}
}
