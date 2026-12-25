import { DbError } from "../common/errors.ts";
import type { Statement } from "./ast.ts";
import { type AnyNode, children } from "./children.ts";
import { statementTree, type TreeNode } from "./tree.ts";

/** Limits for the size of a query. They count nodes of the tree that `EXPLAIN AST` shows. */

/** One node here can stand for some more in that tree, at most for this many on average and in depth. */
const MOST_NODES = 4;

const tooDeep = (limit: number): DbError => new DbError("TOO_DEEP_AST", `AST is too deep. Maximum: ${limit}`);

/** Counts the nodes of a statement, and how many are inside of each other. */
function measure(statement: Statement, maxDepth: number): { size: number; depth: number } {
	let size = 0;
	let depth = 0;
	for (let level: AnyNode[] = [statement]; level.length > 0; depth++) {
		if (depth > maxDepth) throw tooDeep(maxDepth);
		size += level.length;
		level = level.flatMap(children);
	}
	return { size, depth };
}

function measureTree(node: TreeNode): { size: number; depth: number } {
	let size = 1;
	let depth = 0;
	for (const child of node.children) {
		const inner = measureTree(child);
		size += inner.size;
		depth = Math.max(depth, inner.depth + 1);
	}
	return { size, depth };
}

/** Checks the settings `max_ast_depth` and `max_ast_elements`; 0 means that there is no limit. */
export function checkTreeLimits(statement: Statement, maxDepth: number, maxElements: number): void {
	const deepest = maxDepth || Number.POSITIVE_INFINITY;
	const most = maxElements || Number.POSITIVE_INFINITY;
	const estimate = measure(statement, deepest);
	if ((estimate.depth + 1) * MOST_NODES <= deepest && (estimate.size + 10) * MOST_NODES <= most) return;
	const { size, depth } = measureTree(statementTree(statement));
	if (depth > deepest) throw tooDeep(maxDepth);
	if (size > most) throw new DbError("TOO_BIG_AST", `AST is too big. Maximum: ${maxElements}`);
}
