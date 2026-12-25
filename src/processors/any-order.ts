/** Rows that are sorted by enough columns need no order before: nobody can tell then how they came. */
import type { ActionNode, ActionsDag } from "../interpreter/actions.ts";
import { type DataType, LowCardinalityType, NullableType } from "../types/index.ts";
import type { SortDescription } from "./descriptions.ts";
import type { SortingSettings } from "./steps/sorting.ts";

/** Functions whose errors, if they have any, do not say which row it was. */
const harmless = new Set(
	["equals", "not_equals", "less", "greater", "less_or_equals", "greater_or_equals", "and", "or", "not"].concat([
		"plus",
		"minus",
		"multiply",
		"divide",
		"round",
		"length",
		"lower",
		"upper",
		"to_float64",
		"to_string",
	]),
);

/** Whether two values that are not the same always come one after the other in a sort. With floats, 0 and -0 do not. */
export function hasClearOrder(type: DataType): boolean {
	if (type instanceof NullableType || type instanceof LowCardinalityType) return hasClearOrder(type.nested);
	return /^(string|fixed_string|u?int\d+|date|date32|datetime|datetime64|uuid|ipv4|ipv6|bool|enum8|enum16|decimal\d+)$/.test(type.id);
}

/** The columns that decide the order of a sort. Undefined if the way in which its rows come can be seen. */
export function decidingColumns(order: SortDescription, { limits }: SortingSettings): ReadonlySet<string> | undefined {
	// What a limit says or leaves out depends on the rows before.
	if (limits.maxRows > 0 || limits.maxBytes > 0) return undefined;
	return new Set(order.flatMap(({ name, collator }) => (collator ? [] : [name])));
}

/**
 * The columns before some steps that only go into `names`, and into them as they are, so that they can be a {@link ColumnLate}. `condition` is
 * the column that a filter looks at.
 */
export function untouchedSources(
	{ nodes, outputs, projectsInput }: ActionsDag,
	names: ReadonlySet<string>,
	condition?: string,
): Set<string> {
	const read = new Set<ActionNode>();
	const sourceOf = (node: ActionNode): ActionNode => (node.kind === "alias" ? sourceOf(node.children[0]!) : node);
	for (const { kind, children } of nodes) if (kind !== "alias") for (const child of children) read.add(sourceOf(child));
	const taken = new Set<string>();
	const sources = new Set<string>();
	for (const node of outputs) {
		const source = sourceOf(node);
		if (source.kind !== "input") continue;
		if (names.has(node.name) && node.name !== condition && !read.has(source)) sources.add(source.name);
		else taken.add(source.name);
	}
	const inputs = new Set(nodes.flatMap(({ kind, name }) => (kind === "input" ? [name] : [])));
	if (!projectsInput) for (const name of names) if (!inputs.has(name) && name !== condition) sources.add(name);
	for (const name of taken) sources.delete(name);
	return sources;
}

/** The columns before some steps that have become `columns`. Undefined if the steps depend on the order of the rows. */
export function sourcesOf(actions: ActionsDag, columns: ReadonlySet<string>): ReadonlySet<string> | undefined {
	const isHarmless = ({ kind, function: call, deterministic }: ActionNode): boolean =>
		kind !== "array_join" && (!call || (harmless.has(call.name) && !call.stateful && deterministic));
	if (!actions.nodes.every(isHarmless)) return undefined;
	const made = new Map(actions.outputs.map((node) => [node.name, node]));
	const sources = new Set<string>();
	for (const name of columns) {
		let node = made.get(name);
		if (!node) {
			if (!actions.projectsInput) sources.add(name);
			continue;
		}
		while (node.kind === "alias") node = node.children[0]!;
		if (node.kind === "input") sources.add(node.name);
	}
	return sources;
}
