import type { Header } from "../../common/block.ts";
import type { ActionNode, ActionsDag } from "../../interpreter/actions.ts";
import type { SortDescription } from "../descriptions.ts";

/** Follows aliases and `materialize` down to the column that a node only passes on. */
export function originalInput(node: ActionNode): ActionNode | undefined {
	let current = node;
	while (current.kind === "alias" || (current.kind === "function" && current.function!.name === "materialize"))
		current = current.children[0]!;
	return current.kind === "input" ? current : undefined;
}

/** True if the columns come out of the expressions as they were, under the same names. */
export function keepsKeys(actions: ActionsDag, keys: readonly string[]): boolean {
	if (actions.hasArrayJoin) return false;
	return keys.every((key) => {
		const output = actions.find(key);
		return output && originalInput(output)?.name === key;
	});
}

/** True if the node is the column itself, or only ever grows or falls with it. */
function followsColumn(node: ActionNode, column: string): boolean {
	let current: ActionNode | undefined = node;
	while (current && !(current.kind === "input" && current.name === column)) current = current.children[0];
	if (!current) return false;
	for (current = node; current; current = current.children[0]) {
		if (current.kind !== "function") continue;
		const { type } = current.children[0] ?? {};
		if (!type || !current.function!.monotonicity?.(type, null, null, current.children)?.always) return false;
	}
	return true;
}

/** True if rows that are sorted like this are still so after the expressions. */
export function isSortingPreserved(actions: ActionsDag, input: Header, order: SortDescription, ignoredOutput = ""): boolean {
	if (order.length === 0) return true;
	if (actions.hasArrayJoin) return false;
	const taken = new Set(actions.inputs.map(({ name }) => name));
	return order.every(({ name }) => {
		// The column passes by without being touched.
		if (!actions.find(name) && !actions.projectsInput && !taken.has(name) && input.some((column) => column.name === name)) return true;
		return actions.outputs.some((output) => output.name !== ignoredOutput && followsColumn(output, name));
	});
}
