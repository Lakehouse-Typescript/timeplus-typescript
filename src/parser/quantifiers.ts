import type { FunctionCall } from "./ast.ts";
import { call } from "./intervals.ts";

/**
 * Turns `x = ANY (SELECT …)` and the like into other calls: `= ANY` is `IN`, `!= ALL` is `NOT IN`,
 * and the rest compares with one value of the subquery, for example its maximum.
 * `node` is the comparison with the subquery as its second argument; gives `false` if there is no such form of it.
 */
export function rewriteQuantifier(node: FunctionCall, quantifier: "any" | "all"): boolean {
	const isAny = quantifier === "any";
	let aggregate: string;
	if (node.name === "equals" || node.name === "not_equals") {
		const isEqual = node.name === "equals";
		node.name = isEqual ? "in" : "not_in";
		if (isAny === isEqual) return true;
		aggregate = "single_value_or_null";
	} else if (node.name === "greater_or_equals" || node.name === "greater") aggregate = isAny ? "min" : "max";
	else if (node.name === "less_or_equals" || node.name === "less") aggregate = isAny ? "max" : "min";
	else return false;
	const subquery = node.args[1]!;
	if (subquery.kind !== "subquery") return false;
	node.args[1] = {
		kind: "subquery",
		query: {
			kind: "union",
			queries: [
				{
					kind: "select",
					select: [call(aggregate, { kind: "asterisk" })],
					from: [{ kind: "table", table: { kind: "table_expression", subquery } }],
				},
			],
			modes: [],
		},
	};
	return true;
}
