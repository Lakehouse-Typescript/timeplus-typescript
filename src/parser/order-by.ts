import type { InterpolateElement, OrderByElement } from "./ast.ts";
import { expressionRule } from "./expressions.ts";
import { aliasedExpression, identifier, nameRule } from "./identifiers.ts";
import { stringRule } from "./literals.ts";
import { keyword, type Rule, rule } from "./parser.ts";

/** Elements of `ORDER BY` and `INTERPOLATE`. */

const DESCENDING = keyword("DESCENDING");
const DESC = keyword("DESC");
const ASCENDING = keyword("ASCENDING");
const ASC = keyword("ASC");
const NULLS = keyword("NULLS");
const FIRST = keyword("FIRST");
const LAST = keyword("LAST");
const COLLATE = keyword("COLLATE");
const WITH_FILL = keyword("WITH FILL");
const STALENESS = keyword("STALENESS");
const AS = keyword("AS");

const fillParts = [
	[keyword("FROM"), "from"],
	[keyword("TO"), "to"],
	[keyword("STEP"), "step"],
] as const;

export const orderByElementRule: Rule<OrderByElement> = rule("element of ORDER BY expression", (parser) => {
	const expression = aliasedExpression(parser);
	if (!expression) return undefined;
	const descending = parser.quietKeyword(DESCENDING) || parser.quietKeyword(DESC);
	if (!descending && !parser.quietKeyword(ASCENDING)) parser.quietKeyword(ASC);
	const node: OrderByElement = { kind: "order_by_element", expression, descending };
	if (parser.quietKeyword(NULLS)) {
		const isFirst = parser.quietKeyword(FIRST);
		if (!isFirst && !parser.quietKeyword(LAST)) return undefined;
		node.nullsExplicit = true;
		// For descending order this is turned around: nulls are the greatest values if they come first.
		node.nullsLast = isFirst === descending;
	}
	if (parser.quietKeyword(COLLATE)) {
		const collation = stringRule(parser);
		if (collation === undefined) return undefined;
		node.collation = collation;
	}
	if (parser.quietKeyword(WITH_FILL)) {
		node.withFill = {};
		for (const [word, part] of fillParts) {
			if (!parser.quietKeyword(word)) continue;
			const value = aliasedExpression(parser);
			if (!value) return undefined;
			node.withFill[part] = value;
		}
		if (parser.keyword(STALENESS)) {
			const value = aliasedExpression(parser);
			if (!value) return undefined;
			node.withFill.staleness = value;
		}
	}
	return node;
});

export const interpolateElementRule: Rule<InterpolateElement> = rule("element of INTERPOLATE expression", (parser) => {
	const column = nameRule(parser);
	if (column === undefined) return undefined;
	const expression = parser.keyword(AS) ? expressionRule(parser) : identifier(column);
	return expression && { kind: "interpolate_element", column, expression };
});
