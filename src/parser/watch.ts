import type { WatchQuery } from "./ast.ts";
import { parseTableTarget } from "./identifiers.ts";
import { numberRule } from "./literals.ts";
import { keyword, type Rule, rule } from "./parser.ts";

const WATCH = keyword("WATCH");
const EVENTS = keyword("EVENTS");
const LIMIT = keyword("LIMIT");

export const watchRule: Rule<WatchQuery> = rule("WATCH query", (parser) => {
	const target = parser.keyword(WATCH) ? parseTableTarget(parser) : undefined;
	if (!target) return undefined;
	const node: WatchQuery = { kind: "watch", ...target };
	if (parser.keyword(EVENTS)) node.events = true;
	if (parser.keyword(LIMIT)) {
		const limit = numberRule(parser);
		if (!limit) return undefined;
		node.limit = limit;
	}
	return node;
});
