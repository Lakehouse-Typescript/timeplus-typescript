import { DbError } from "../common/errors.ts";
import { actionText, placeActions } from "../processors/explain-actions.ts";
import type { ActionNode, ActionsDag } from "./actions.ts";

/** Refuses expressions that need more places for columns than `max_temporary_columns`. */
export function checkTemporaryColumns(dag: ActionsDag): void {
	const most = dag.context.settings.number("max_temporary_columns");
	if (most === 0 || placeActions(dag).places <= most) return;
	const names = dag.nodes.map(({ name }) => name).join(", ");
	throw new DbError("TOO_MANY_TEMPORARY_COLUMNS", `Too many temporary columns: ${names}. Maximum: ${most}`);
}

/** Refuses expressions that hold more columns at a time than `max_temporary_non_const_columns`, not counting constants. */
export function checkNonConstantColumns(dag: ActionsDag, isConstant: (node: ActionNode) => boolean): void {
	const most = dag.context.settings.number("max_temporary_non_const_columns");
	if (most === 0) return;
	const { actions, places } = placeActions(dag);
	const held = new Array<ActionNode | undefined>(places);
	for (const action of actions) {
		const { node, args, result } = action;
		if (node.kind !== "input") for (const { position, neededLater } of args) if (!neededLater) held[position] = undefined;
		held[result] = isConstant(node) ? undefined : node;
		const names = held.flatMap((column) => (column ? [`\n${column.name}`] : []));
		if (names.length <= most) continue;
		const message = `Too many temporary non-const columns:${names.join("")}. Maximum: ${most}`;
		throw new DbError("TOO_MANY_TEMPORARY_NON_CONST_COLUMNS", `${message}: while executing '${actionText(action)}'`);
	}
}
