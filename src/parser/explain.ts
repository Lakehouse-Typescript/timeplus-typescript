import type { ExplainQuery } from "./ast.ts";
import { createStreamRule, tableOverrideRule } from "./create.ts";
import { subqueryRules } from "./expressions.ts";
import { insertRule } from "./insert.ts";
import { keyword, type Parser, type Rule, rule } from "./parser.ts";
import { selectUnionRule } from "./select.ts";
import { settingsListRule } from "./settings.ts";
import { tableFunctionRule } from "./simple-expressions.ts";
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

function parseExplain(parser: Parser, onlySelect: boolean): ExplainQuery | undefined {
	if (!parser.keyword(EXPLAIN)) return undefined;
	const type = kinds.find(([word]) => parser.keyword(word))?.[1] ?? "plan";
	const node: ExplainQuery = { kind: "explain", type };
	const settings = settingsListRule(parser);
	if (settings) node.settings = settings.changes;
	if (type === "current_transaction") return node;
	if (type === "table_override") {
		const tableFunction = tableFunctionRule(parser);
		const override = tableFunction && tableOverrideRule(parser);
		return override && { ...node, tableFunction: tableFunction!, override };
	}
	let query = type === "ast" ? queryRule(parser) : selectUnionRule(parser);
	if (!onlySelect && type !== "ast") query ??= createStreamRule(parser) ?? insertRule(parser);
	return query && { ...node, query };
}

export const explainRule: Rule<ExplainQuery> = rule("EXPLAIN", (parser) => parseExplain(parser, false));
/** `EXPLAIN` in brackets. */
subqueryRules.explain = rule("EXPLAIN", (parser) => parseExplain(parser, true));
