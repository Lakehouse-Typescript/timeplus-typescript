import type { Block } from "../common/block.ts";
import { findFunction } from "../functions/function.ts";
import { type ActionNode, ActionsDag, isLambda } from "../interpreter/actions.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { isIndexHint } from "../interpreter/expression.ts";
import { setOf } from "../interpreter/set.ts";
import { constantCondition, rowFilter } from "../processors/filter.ts";
import { filterRows, runActions } from "./mergetree/blocks.ts";
import { fillSet } from "./mergetree/filter-tree.ts";

/** Conditions on columns that say where rows are, such as `_part` or `_file`: they decide what is read at all. */

const callOf = (node: ActionNode): string | undefined => (node.kind === "function" ? node.function!.name : undefined);

/** Calls such as `rand()` give each row its own value, so one for a whole part says nothing about its rows. */
function isOfRow({ function: call }: ActionNode): boolean {
	return call?.deterministicInQuery === false || call?.stateful === true || (isLambda(call) && call.body.nodes.some(isOfRow));
}

/** The conditions that all have to be met: those of `and`, and what `index_hint` says. */
function conjuncts(node: ActionNode): readonly ActionNode[] {
	if (callOf(node) === "and") return node.children;
	return isIndexHint(node.function) ? node.function.actions.outputs : [node];
}

/** The part of a condition that these columns decide alone. Rows that do not meet it do not meet the whole either. */
export function splitFilter(filter: ActionsDag, allowed: ReadonlySet<string>): ActionsDag | undefined {
	const result = new ActionsDag(filter.context);
	const known = new Map<ActionNode, boolean>();
	const canCompute = (node: ActionNode): boolean => {
		let answer = known.get(node);
		if (answer === undefined) {
			answer =
				node.kind === "input" ? allowed.has(node.name) : node.kind !== "array_join" && !isOfRow(node) && node.children.every(canCompute);
			known.set(node, answer);
		}
		return answer;
	};
	const copies = new Map<ActionNode, ActionNode>();
	const inputs = new Map<string, ActionNode>();
	const copy = (node: ActionNode): ActionNode => {
		let made = copies.get(node);
		if (made) return made;
		const children = node.children.map(copy);
		if (node.kind === "input") {
			made = inputs.get(node.name) ?? result.addInput(node.name, node.type);
			inputs.set(node.name, made);
		} else if (node.kind === "alias") made = result.addAlias(children[0]!, node.name);
		else if (node.kind === "function" && !node.constant) made = result.addFunction(node.function!, children, node.name);
		else made = result.addConstant(node.name, node.type, node.constant!, node.deterministic);
		copies.set(node, made);
		return made;
	};
	const all = (conditions: readonly ActionNode[]): ActionNode | undefined =>
		conditions.length > 1 ? result.addFunction(findFunction("and")!, conditions) : conditions[0];
	const split = (node: ActionNode): ActionNode | undefined => {
		const parts = conjuncts(node);
		if (parts.length !== 1 || parts[0] !== node) return all(parts.map(split).filter((part) => part !== undefined));
		if (callOf(node) !== "or") return canCompute(node) ? copy(node) : undefined;
		const children = node.children.map(split).filter((child) => child !== undefined);
		return children.length === node.children.length ? result.addFunction(node.function!, children) : undefined;
	};
	const condition = split(filter.outputs[0]!);
	if (!condition) return undefined;
	result.outputs = [condition];
	result.removeUnused();
	return result;
}

/** Leaves the rows that meet a condition. Subqueries of `IN` run now. */
export async function filterBlock(block: Block, filter: ActionsDag, context: QueryContext): Promise<Block> {
	for (const { constant } of filter.nodes) {
		const set = setOf(constant);
		const step = set && !set.ready && set.plan();
		if (step) await fillSet(step, set, context);
	}
	const { column } = runActions(filter, block).find(filter.outputs[0]!.name)!;
	const same = constantCondition(column);
	if (same) return block;
	const { mask, count } = same === false ? { mask: new Uint8Array(block.rows), count: 0 } : rowFilter(column);
	return filterRows(block, mask, count);
}
