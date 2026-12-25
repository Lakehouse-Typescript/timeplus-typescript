import { findFunction } from "../functions/function.ts";
import { type ActionNode, ActionsDag } from "../interpreter/actions.ts";
import type { QueryContext } from "../interpreter/context.ts";
import type { FilterableSource } from "../processors/plan.ts";

/** One graph for all conditions that a source was told of. Its only output says whether all of them hold. */
export function filterOf(filters: FilterableSource["filters"], context: QueryContext): ActionsDag | undefined {
	if (filters.length === 0) return undefined;
	const result = new ActionsDag(context);
	const copies = new Map<ActionNode, ActionNode>();
	const inputs = new Map<string, ActionNode>();
	const copy = (node: ActionNode): ActionNode => {
		const known = copies.get(node);
		if (known) return known;
		const children = node.children.map(copy);
		let made: ActionNode;
		switch (node.kind) {
			case "input":
				made = inputs.get(node.name) ?? result.addInput(node.name, node.type, node.constant);
				inputs.set(node.name, made);
				break;
			case "constant":
				made = result.addConstant(node.name, node.type, node.constant!, node.deterministic);
				break;
			case "alias":
				made = result.addAlias(children[0]!, node.name);
				break;
			case "array_join":
				made = result.addArrayJoin(children[0]!, node.name);
				break;
			case "function":
				made = result.addFunction(node.function!, children, node.name);
		}
		copies.set(node, made);
		return made;
	};
	const conditions = filters.map(({ actions, column }) => copy(actions.get(column)));
	result.outputs = [conditions.length === 1 ? conditions[0]! : result.addFunction(findFunction("and")!, conditions)];
	return result;
}
