import type { Header } from "../../common/block.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { buildExpressions } from "../../interpreter/expression.ts";
import { isInOperator } from "../../interpreter/rewrite/walk.ts";
import type { PreparedSets } from "../../interpreter/set.ts";
import type { Expression, FunctionCall, Identifier, SelectQuery } from "../../parser/ast.ts";
import { walk } from "../../parser/index.ts";
import { filterBlock } from "../virtual-filter.ts";
import type { DataPart } from "./part.ts";
import type { PartSchema } from "./schema.ts";
import { describeParts } from "./virtuals.ts";

/** The conditions that all have to be met. */
function conditionsIn(node: Expression | undefined): Expression[] {
	if (!node) return [];
	const isList = node.kind === "function" && (node.name === "and" || node.name === "index_hint");
	return isList ? (node as FunctionCall).args.flatMap(conditionsIn) : [node];
}

/** Whether an expression has the same value for all rows of a part. */
function isFixed(node: Expression, header: Header, context: QueryContext): boolean {
	const decisive = node.kind === "function" && isInOperator(node.name) ? node.args[0]! : node;
	let isKnown = true;
	walk(decisive, (child) => {
		if (child.kind === "identifier") isKnown &&= header.some(({ name }) => name === (child as Identifier).parts.join("."));
		else if (child.kind === "subquery") isKnown = false;
		return isKnown;
	});
	return isKnown && buildExpressions([decisive], header, context, { project: true }).outputs[0]!.constant !== undefined;
}

/** Counts the rows that a query without `GROUP BY` would find, if its conditions are only about whole parts. Undefined if they are not. */
export async function countRowsOfParts(
	parts: readonly DataPart[],
	schema: PartSchema,
	{ where, prewhere }: SelectQuery,
	sets: PreparedSets,
	context: QueryContext,
): Promise<number | undefined> {
	if (parts.length === 0) return 0;
	const conditions = [...conditionsIn(where), ...conditionsIn(prewhere)];
	const { columns } = describeParts(parts.slice(0, 1), schema);
	const first = columns.map(({ name, type, column }) => ({ name, type, constant: column }));
	if (!conditions.every((condition) => isFixed(condition, first, context))) return undefined;
	const all: Expression = conditions.length === 1 ? conditions[0]! : { kind: "function", name: "and", args: conditions };
	const block = describeParts(parts, schema);
	const filter = buildExpressions([all], block.columns, context, { sets, project: true });
	const left = await filterBlock(block, filter, context);
	const names = left.columns.find(({ name }) => name === "_part")!.column;
	const wanted = new Set(Array.from({ length: left.rows }, (_, row) => names.get(row)));
	return parts.reduce((sum, part) => sum + (wanted.has(part.name.toString()) ? part.rows : 0), 0);
}
