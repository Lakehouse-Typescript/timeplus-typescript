import type { Block } from "../common/block.ts";
import { type ActionNode, ActionsDag } from "../interpreter/actions.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { setOf } from "../interpreter/set.ts";
import { constantCondition, rowFilter } from "../processors/filter.ts";
import { filterRows, runActions } from "./mergetree/blocks.ts";
import { fillSet } from "./mergetree/filter-tree.ts";

/** Conditions on columns that say where rows are, such as `_part` or `_file`: they decide what is read at all. */

const callOf = (node: ActionNode): string | undefined => (node.kind === "function" ? node.function!.name : undefined);

/** The part of a condition that these columns decide alone. Rows that do not meet it do not meet the whole either. */
export function splitFilter(filter: ActionsDag, allowed: ReadonlySet<string>): ActionsDag | undefined {
	const result = new ActionsDag(filter.context);
	const known = new Map<ActionNode, boolean>();
	const canCompute = (node: ActionNode): boolean => {
		let answer = known.get(node);
		if (answer === undefined) {
			answer = node.kind === "input" ? allowed.has(node.name) : node.kind !== "array_join" && node.children.every(canCompute);
			known.set(node, answer);
		}
		return answer;
	};
	const copies = new Map<ActionNode, ActionNode>();
	const copy = (node: ActionNode): ActionNode => {
		let made = copies.get(node);
		if (made) return made;
		const children = node.children.map(copy);
		if (node.kind === "input") made = result.addInput(node.name, node.type);
		else if (node.kind === "alias") made = result.addAlias(children[0]!, node.name);
		else if (node.kind === "function" && !node.constant) made = result.addFunction(node.function!, children, node.name);
		else made = result.addConstant(node.name, node.type, node.constant!, node.deterministic);
		copies.set(node, made);
		return made;
	};
	const split = (node: ActionNode): ActionNode | undefined => {
		const call = callOf(node);
		if (call !== "and" && call !== "or") return canCompute(node) ? copy(node) : undefined;
		const children = node.children.map(split);
		const found = children.filter((child) => child !== undefined);
		if (found.length === 0 || (call === "or" && found.length < children.length)) return undefined;
		if (found.length > 1) return result.addFunction(node.function!, found);
		return found[0]!.type.equals(node.type) ? found[0] : undefined;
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
