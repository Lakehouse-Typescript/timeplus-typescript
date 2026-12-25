import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { type ActionNode, ActionsDag } from "../../interpreter/actions.ts";
import { castFunction } from "../../interpreter/cast.ts";
import { getFunction } from "../../interpreter/expression.ts";
import { ColumnSet } from "../sets.ts";
import { types } from "../../types/index.ts";

type Columns = ReadonlyMap<string, Header[number]>;

function outputNamed(actions: ActionsDag, name: string): ActionNode {
	const node = actions.find(name);
	if (node) return node;
	throw new DbError("LOGICAL_ERROR", `Outputs for ActionsDAG does not contain filter column name ${name}`);
}

/** The parts of a condition that are joined by `and`. */
export function conditionsOf(predicate: ActionNode): Set<ActionNode> {
	const result = new Set<ActionNode>();
	const visited = new Set([predicate]);
	const stack = [predicate];
	for (let node = stack.pop(); node; node = stack.pop()) {
		if (node.kind !== "function" || node.function!.name !== "and") {
			result.add(node);
			continue;
		}
		for (const child of node.children) {
			if (visited.has(child)) continue;
			visited.add(child);
			stack.push(child);
		}
	}
	return result;
}

/** Sorts the parts of a condition by whether they can be computed from some inputs alone. */
function splitConditions(predicate: ActionNode, inputs: ReadonlySet<ActionNode>): { allowed: ActionNode[]; rejected: ActionNode[] } {
	const parts = conditionsOf(predicate);
	const known = new Set(inputs);
	const allowed: ActionNode[] = [];
	const rejected: ActionNode[] = [];
	const visited = new Set<ActionNode>();
	const visit = (node: ActionNode): void => {
		if (visited.has(node)) return;
		visited.add(node);
		node.children.forEach(visit);
		if (node.kind !== "array_join" && node.kind !== "input" && node.children.every((child) => known.has(child))) known.add(node);
		if (parts.has(node)) (known.has(node) ? allowed : rejected).push(node);
	};
	visit(predicate);
	return { allowed, rejected };
}

/** Inputs with these names; the first one if there are several. */
function inputsNamed(actions: ActionsDag, names: Iterable<string>): Set<ActionNode> {
	const byName = new Map<string, ActionNode[]>();
	for (const input of actions.inputs) byName.set(input.name, [...(byName.get(input.name) ?? []), input]);
	const result = new Set<ActionNode>();
	for (const name of names) {
		const input = byName.get(name)?.shift();
		if (input) result.add(input);
	}
	return result;
}

/** Expressions that give all columns of `header` and in front of them whether all of `conditions` are met. */
function conjunctionOf(actions: ActionsDag, conditions: readonly ActionNode[], header: Header): ActionsDag | undefined {
	if (conditions.length === 0) return undefined;
	const result = actions.subgraph(conditions);
	const parts = [...result.outputs];
	const condition = parts.length > 1 ? result.addFunction(getFunction("and", actions.context), parts) : parts[0]!;
	const taken = new Map<string, ActionNode[]>();
	for (const input of result.inputs) taken.set(input.name, [...(taken.get(input.name) ?? []), input]);
	result.inputs = [];
	result.outputs = [condition];
	for (const { name, type, constant } of header) {
		const known = taken.get(name)?.shift();
		const input = known ?? result.addInput(name, type, constant);
		if (known) result.inputs.push(known);
		if (input.name !== condition.name) result.outputs.push(input);
	}
	return result;
}

/** Leaves only some parts of a condition, after the others have found another place. */
function keepConditions(actions: ActionsDag, predicate: ActionNode, rest: ActionNode[], removesFilter: boolean): void {
	const { name, type } = predicate;
	const change = (changes: Partial<ActionNode>): void => {
		Object.assign(predicate, { children: [], constant: undefined, function: undefined, ...changes });
	};
	if (rest.length === 0) {
		if (removesFilter) actions.outputs = actions.outputs.filter((node) => node !== predicate);
		else if (predicate.kind !== "input") change({ kind: "constant", constant: type.columnOf([1]), deterministic: true });
		else {
			const constant = actions.addConstant(name, type, type.columnOf([1]));
			actions.outputs = actions.outputs.map((node) => (node === predicate ? constant : node));
		}
	} else if (rest.length > 1) {
		const call = actions.addFunction(getFunction("and", actions.context), rest, name);
		actions.nodes.pop();
		change({ ...call });
	} else if (rest[0]!.type.equals(type)) {
		change({ kind: "alias", children: rest, constant: rest[0]!.constant, deterministic: rest[0]!.deterministic });
	} else {
		const typeName = actions.addConstant(type.name, types.string, types.string.columnOf([type.name]));
		const call = actions.addFunction(castFunction(), [rest[0]!, typeName], name);
		actions.nodes.pop();
		change({ ...call });
	}
	actions.removeUnused(true);
}

/**
 * Takes the parts of a filter that need only `available` columns out of its expressions, and gives expressions for a filter of its own.
 * `all` is the header that this new filter gets and passes on.
 */
export function takeConditions(
	actions: ActionsDag,
	filterColumn: string,
	removesFilter: boolean,
	available: Iterable<string>,
	all: Header,
): ActionsDag | undefined {
	const predicate = outputNamed(actions, filterColumn);
	if (predicate.kind === "constant") return undefined;
	const { allowed, rejected } = splitConditions(predicate, inputsNamed(actions, available));
	const taken = conjunctionOf(actions, allowed, all);
	if (taken) keepConditions(actions, predicate, rejected, removesFilter);
	return taken;
}

/** A copy of what one node needs, with other inputs in place of some of its columns. What is constant now becomes one. */
function replaceColumns(actions: ActionsDag, node: ActionNode, columns: Columns): ActionsDag {
	const result = new ActionsDag(actions.context);
	const inputs = new Map<string, ActionNode>();
	const inputFor = ({ name, type, constant }: Header[number]): ActionNode => {
		let input = inputs.get(name);
		if (!input) {
			input = result.addInput(name, type, constant);
			inputs.set(name, input);
		}
		return input;
	};
	const copies = new Map<ActionNode, ActionNode>();
	const copy = (old: ActionNode): ActionNode => {
		const other = columns.get(old.name);
		if (other) return inputFor(other);
		if (old.kind === "input") return inputFor(old);
		// Proton gets to the last argument first, which shows in EXPLAIN.
		for (const child of old.children.toReversed()) visit(child);
		const children = old.children.map(visit);
		if (old.kind === "constant") return result.addConstant(old.name, old.type, old.constant!, old.deterministic);
		if (old.kind === "alias") return result.addAlias(children[0]!, old.name);
		if (old.kind === "array_join") return result.addArrayJoin(children[0]!);
		return result.addFunction(old.function!, children);
	};
	const visit = (old: ActionNode): ActionNode => {
		let made = copies.get(old);
		if (!made) {
			made = copy(old);
			copies.set(old, made);
		}
		return made;
	};
	result.outputs = [visit(node)];
	return result;
}

/** Columns that a join makes equal: for each column of one side the one of the other side. */
export interface EqualColumns {
	readonly leftToRight: Columns;
	readonly rightToLeft: Columns;
}

/** The filter for one side of a join. Columns of the other side are replaced by those that they are equal to. */
function filterForSide(filter: ActionsDag, header: Header, columns: Columns): ActionsDag {
	const result = replaceColumns(filter, filter.outputs[0]!, columns);
	const has = (name: string): boolean => header.some((column) => column.name === name);
	if (has(result.outputs[0]!.name)) result.outputs[0] = result.addAlias(result.outputs[0]!, `__filter${result.outputs[0]!.name}`);
	const inputs = new Map(result.inputs.map((input) => [input.name, [input]]));
	for (const input of filter.inputs) {
		if (inputs.has(input.name)) continue;
		const { name, type, constant } = columns.get(input.name) ?? input;
		inputs.set(input.name, [result.addInput(name, type, constant)]);
	}
	for (const { name, type, constant } of header) {
		const input = inputs.get(name)?.shift() ?? result.addInput(name, type, constant);
		if (input !== result.outputs[0]) result.outputs.push(input);
	}
	return result;
}

export interface SideFilter {
	readonly actions: ActionsDag;
	readonly removesFilter: boolean;
}

/** Takes parts of a filter on the result of a join out of its expressions, for filters on the two sides. */
export function takeJoinConditions(
	actions: ActionsDag,
	filterColumn: string,
	removesFilter: boolean,
	left: { readonly header: Header; readonly available: readonly string[] },
	right: { readonly header: Header; readonly available: readonly string[] },
	equal: EqualColumns & { readonly available: readonly string[] },
): { readonly left?: SideFilter | undefined; readonly right?: SideFilter | undefined } {
	const predicate = outputNamed(actions, filterColumn);
	if (predicate.kind === "constant") return {};
	const split = (names: readonly string[]) => splitConditions(predicate, inputsNamed(actions, names));
	const [forLeft, forRight, forBoth] = [split(left.available), split(right.available), split(equal.available)];
	const [toLeft, toRight] = [new Set(forLeft.allowed), new Set(forRight.allowed)];
	for (const node of forBoth.allowed) {
		toLeft.add(node);
		toRight.add(node);
	}
	const rejected = new Set([...forLeft.rejected, ...forRight.rejected, ...forBoth.rejected]);
	const rest = [...rejected].filter((node) => !toLeft.has(node) && !toRight.has(node));
	const [leftConditions, rightConditions] = [[...toLeft], [...toRight]];
	if (rest.length === 1 && !rest[0]!.type.equals(predicate.type)) {
		if (leftConditions[0]?.kind === "constant" || rightConditions[0]?.kind === "constant") return {};
	}
	const sideFilter = (conditions: readonly ActionNode[], header: Header, columns: Columns): SideFilter | undefined => {
		const taken = conjunctionOf(actions, conditions, header);
		if (!taken) return undefined;
		const filter = filterForSide(taken, header, columns);
		return { actions: filter, removesFilter: !header.some(({ name }) => name === filter.outputs[0]!.name) };
	};
	const result = {
		left: sideFilter(leftConditions, left.header, equal.rightToLeft),
		right: sideFilter(rightConditions, right.header, equal.leftToRight),
	};
	if (result.left || result.right) keepConditions(actions, predicate, rest, removesFilter);
	return result;
}

/** True if the filter drops rows where all columns of `header` have their default values, as in rows without a match in an outer join. */
export function dropsDefaults(actions: ActionsDag, filterColumn: string, header: Header): boolean {
	const defaults = new Map<string, Header[number]>();
	for (const { name, type, constant } of actions.inputs) {
		if (constant || !header.some((column) => column.name === name)) continue;
		defaults.set(name, { name, type, constant: type.defaults(1) });
	}
	let node: ActionNode;
	try {
		node = replaceColumns(actions, outputNamed(actions, filterColumn), defaults).outputs[0]!;
	} catch {
		return false;
	}
	const { constant, type } = node;
	if (!constant || constant instanceof ColumnSet || !/^(uint8|bool|nothing|nullable\(nothing\))$/.test(type.name)) return false;
	const value = constant.get(0);
	return value === null || Number(value) === 0;
}
