import { DbError } from "../common/errors.ts";
import type { ActionNode } from "./actions.ts";
import type { QueryInterpreter } from "./query.ts";
import type { PreparedSelect } from "./select.ts";

/**
 * Throws if the columns that are `required` of a subquery are not the same when they are computed again: rows that are taken back later
 * could not be found then. `what` is the subject of the message.
 */
export function checkDeterministic(interpreter: QueryInterpreter, required: readonly string[], what: string): void {
	const { prepared, children } = interpreter as { prepared?: PreparedSelect; children?: readonly QueryInterpreter[] };
	for (const child of children ?? []) checkDeterministic(child, required, what);
	if (!prepared) return;
	const { projection, beforeOrderBy } = prepared.analysis;
	const inputs = new Set<string>();
	const visited = new Set<ActionNode>();
	const visit = (node: ActionNode, each: (node: ActionNode) => void): void => {
		if (visited.has(node)) return;
		visited.add(node);
		for (const child of node.children) visit(child, each);
		each(node);
	};
	for (const node of projection.outputs) {
		if (required.length > 0 && !required.includes(node.name)) continue;
		visit(node, ({ kind, name }) => {
			if (kind === "input") inputs.add(name);
		});
	}
	const found: string[] = [];
	for (const node of beforeOrderBy.outputs) {
		if (!inputs.has(node.name)) continue;
		visit(node, ({ kind, name, function: called }) => {
			if (kind === "function" && called?.deterministicInQuery === false) found.push(`\`${name}\``);
		});
	}
	if (found.length === 0) return;
	throw new DbError(
		"UNSUPPORTED",
		`${what} does not support non-deterministic functions in the SELECT clause. ` +
			`Please remove or replace the following non-deterministic functions: ${found.join(", ")}`,
	);
}
