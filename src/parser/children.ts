import type { Expression, OrderByElement, SelectQuery, SelectUnion, WindowDefinition } from "./ast.ts";

/** Going through the parts of any node. */

/** An object of the tree that has a kind. */
export interface AnyNode {
	kind: string;
}

type Slots = Record<string, unknown>;

/** Objects inside of nodes that are no nodes themselves, such as the frame of a window or `{ limit, by }`. */
const isNode = (value: object): value is AnyNode => typeof (value as Partial<AnyNode>).kind === "string";

/** Values of literals and types are never changed, so copies can share them. */
const isShared = (key: string, owner: object): boolean =>
	key === "type" || (key === "value" && (owner as Partial<AnyNode>).kind === "literal");

/** Properties that have an object as value which is no part of the query. */
const isValue = (key: string, owner: object): boolean => key === "changes" || key === "settings" || isShared(key, owner);

function visit(owner: object, change: (node: AnyNode) => AnyNode): void {
	const slots = owner as Slots;
	for (const key in slots) {
		const value = slots[key];
		if (typeof value !== "object" || value === null || isValue(key, owner)) continue;
		if (isNode(value)) {
			const next = change(value);
			if (next !== value) slots[key] = next;
		} else visit(value, change);
	}
}

/** The nodes directly inside of a node, in the order in which they were set. */
export function children(node: object): AnyNode[] {
	const found: AnyNode[] = [];
	visit(node, (child) => {
		found.push(child);
		return child;
	});
	return found;
}

/** Puts in place of each node directly inside of `node` what `change` gives for it. Changes `node` itself and gives it back. */
export function mapChildren<T extends object>(node: T, change: (node: AnyNode) => AnyNode): T {
	visit(node, change);
	return node;
}

/** Copy of a node with copies of all nodes inside of it. The values of literals and types are shared. */
export function cloneNode<T extends object>(node: T): T {
	return copyValue(node) as T;
}

function copyValue(value: unknown): unknown {
	if (typeof value !== "object" || value === null) return value;
	if (Array.isArray(value)) return value.map(copyValue);
	const copy = { ...value } as Slots;
	for (const key in copy) if (typeof copy[key] === "object" && !isShared(key, value)) copy[key] = copyValue(copy[key]);
	return copy;
}

/** Calls `see` for a node and all nodes inside of it; does not go into a node for which it gives `false`. */
export function walk(node: AnyNode, see: (node: AnyNode) => boolean | undefined): void {
	const waiting = [node];
	for (let next = waiting.pop(); next; next = waiting.pop()) if (see(next) !== false) waiting.push(...children(next).reverse());
}

/** Nodes that have a column name. */
export type NamedNode = Expression | OrderByElement | WindowDefinition | SelectQuery | SelectUnion;
