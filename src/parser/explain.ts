import type { ExplainQuery } from "./ast.ts";
import { insertRule } from "./insert.ts";
import { keyword, type Rule, rule } from "./parser.ts";
import { selectUnionRule } from "./select.ts";
import { settingsListRule } from "./settings.ts";
import { queryRule } from "./statements.ts";

const EXPLAIN = keyword("EXPLAIN");

const kinds = [
	[keyword("AST"), "ast"],
	[keyword("SYNTAX"), "syntax"],
	[keyword("PIPELINE"), "pipeline"],
	[keyword("PLAN"), "plan"],
	[keyword("ESTIMATE"), "estimate"],
	[keyword("TABLE OVERRIDE"), "table_override"],
	[keyword("CURRENT TRANSACTION"), "current_transaction"],
] as const;

export const explainRule: Rule<ExplainQuery> = rule("EXPLAIN", (parser) => {
	if (!parser.keyword(EXPLAIN)) return undefined;
	const type = kinds.find(([word]) => parser.keyword(word))?.[1] ?? "plan";
	const node: ExplainQuery = { kind: "explain", type };
	const settings = settingsListRule(parser);
	if (settings) node.settings = settings.changes;
	if (type === "current_transaction") return node;
	const query = type === "ast" ? queryRule(parser) : (selectUnionRule(parser) ?? insertRule(parser));
	return query && { ...node, query };
});
