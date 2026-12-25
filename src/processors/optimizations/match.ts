import type { ActionNode, ActionsDag } from "../../interpreter/actions.ts";

/** How a column follows another one: up or down with it, and with different values wherever the other one has different ones. */
export interface Monotony {
	readonly direction: 1 | -1;
	readonly strict: boolean;
}

/** The node of other expressions that computes the same, or that the node follows. */
export interface Match {
	readonly node: ActionNode;
	/** Absent if both are the same. */
	readonly monotony?: Monotony | undefined;
}

/** Functions of one column that never give the same value for two values. */
const strictFunctions: ReadonlySet<string> = new Set([
	"abs",
	"divide",
	"factorial",
	"from_modified_julian_day",
	"int_exp2",
	"int_exp10",
	"negate",
	"to_modified_julian_day",
	"to_timezone",
]);

function monotonyOf(node: ActionNode, child: ActionNode): Monotony | undefined {
	const found = node.function!.monotonicity?.(child.type, null, null, node.children);
	return found && { direction: found.increasing ? 1 : -1, strict: strictFunctions.has(node.function!.name) };
}

/** Finds nodes of `inner` that compute the same as those of `outer`, which start from columns of the same names. */
export function matchNodes(inner: ActionsDag, outer: ActionsDag): Map<ActionNode, Match | undefined> {
	const parents = new Map<ActionNode, Set<ActionNode>>();
	const inputs = new Map<string, ActionNode>();
	const collect = (node: ActionNode): void => {
		if (parents.has(node)) return;
		parents.set(node, new Set());
		if (node.kind === "input" && !inputs.has(node.name)) inputs.set(node.name, node);
		for (const child of node.children) {
			collect(child);
			parents.get(child)!.add(node);
		}
	};
	inner.outputs.forEach(collect);

	const matches = new Map<ActionNode, Match | undefined>();
	const find = (node: ActionNode): Match | undefined => {
		const { kind, children } = node;
		if (kind === "input") {
			const same = inputs.get(node.name);
			return same && { node: same };
		}
		if (kind === "alias") return visit(children[0]!);
		if (kind !== "function") return undefined;
		const mapped = children.map((child) => {
			const match = visit(child);
			return match?.monotony ? undefined : match?.node;
		});
		if (mapped.length > 0 && !mapped.includes(undefined)) {
			for (const parent of parents.get(mapped[0]!)!) {
				if (parent.kind !== "function" || parent.function!.name !== node.function!.name) continue;
				if (parent.children.length !== mapped.length || parent.children.some((child, i) => child !== mapped[i])) continue;
				return { node: parent };
			}
		}
		const varying = children.filter((child) => !child.constant);
		if (varying.length !== 1) return undefined;
		const below = visit(varying[0]!);
		const monotony = below && monotonyOf(node, varying[0]!);
		if (!monotony) return undefined;
		const { direction, strict } = below.monotony ?? { direction: 1, strict: true };
		return { node: below.node, monotony: { direction: direction === monotony.direction ? 1 : -1, strict: strict && monotony.strict } };
	};
	const visit = (node: ActionNode): Match | undefined => {
		if (!matches.has(node)) matches.set(node, find(node));
		return matches.get(node);
	};
	outer.nodes.forEach(visit);
	return matches;
}
