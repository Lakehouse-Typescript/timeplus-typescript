import { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { ExplainQuery, LiteralValue, SelectQuery, SettingChange, Statement } from "../../parser/ast.ts";
import { type AnyNode, dumpTree, formatLiteral, formatNode, statementTree, walk } from "../../parser/index.ts";
import { explainPipeline, explainPlan, explainPlanJson } from "../../processors/explain.ts";
import { types } from "../../types/index.ts";
import type { QueryContext } from "../context.ts";
import { registerStatement } from "../execute.ts";
import { interpretQuery } from "../query.ts";
import { completePlan } from "../run-query.ts";
import { type SelectInterpreter, showView } from "../select.ts";
import { rowsOf } from "./common.ts";

/** Names of kinds of values as Proton has them in messages. */
const kindNames: Partial<Record<LiteralValue["type"], string>> = {
	string: "String",
	int64: "Int64",
	float64: "Float64",
	array: "Array",
	tuple: "Tuple",
	map: "Map",
	null: "Null",
};

/** The settings that stand between `EXPLAIN` and the query. */
function readSettings<Name extends string>(
	changes: readonly SettingChange[] | undefined,
	kind: string,
	defaults: Readonly<Record<Name, boolean>>,
): Record<Name, boolean> {
	const values: Record<Name, boolean> = { ...defaults };
	for (const { name, value } of changes ?? []) {
		if (!Object.hasOwn(defaults, name)) {
			const known = Object.keys(defaults).join(", ");
			throw new DbError("UNKNOWN_SETTING", `Unknown setting "${name}" for EXPLAIN ${kind} query. Supported settings: ${known}`);
		}
		if (value.type !== "uint64" && value.type !== "bool") {
			throw new DbError(
				"INVALID_SETTING_VALUE",
				`Invalid type ${kindNames[value.type]} for setting "${name}" only boolean settings are supported`,
			);
		}
		const number = Number(value.value);
		if (number > 1) {
			throw new DbError("INVALID_SETTING_VALUE", `Invalid value ${formatLiteral(value)} for setting "${name}". Expected boolean type`);
		}
		values[name as Name] = number === 1;
	}
	return values;
}

function forbidSettings({ settings }: ExplainQuery, kind: string): void {
	if (settings) throw new DbError("UNKNOWN_SETTING", `Settings are not supported for EXPLAIN ${kind} query.`);
}

const planSettings = {
	header: false,
	description: true,
	actions: false,
	indexes: false,
	optimize: true,
	json: false,
	sorting: false,
};

/** Shows a query as it is after all rewrites. */
async function explainSyntax(query: Statement, context: QueryContext): Promise<string> {
	const selects: SelectQuery[] = [];
	walk(query, (node: AnyNode) => {
		if (node.kind !== "select") return undefined;
		selects.push(node as SelectQuery);
		return false;
	});
	for (const select of selects) {
		const options = { stage: "fetch_columns", onlyAnalyze: true, modifyInPlace: true } as const;
		const interpreter = await interpretQuery(select, context.child(), options);
		const { table, viewQuery } = (interpreter as SelectInterpreter).prepared;
		if (table?.inlineQuery && viewQuery) showView(select, viewQuery);
	}
	return formatNode(query, { multiline: true });
}

async function explain(explained: ExplainQuery, context: QueryContext): Promise<string[]> {
	const { type, query, settings } = explained;
	switch (type) {
		case "ast":
			forbidSettings(explained, "AST");
			return dumpTree(statementTree(query!)).replace(/\n$/, "").split("\n");
		case "syntax":
			forbidSettings(explained, "SYNTAX");
			return (await explainSyntax(query!, context)).split("\n");
		case "plan": {
			if (query?.kind !== "union") throw new DbError("INCORRECT_QUERY", "Only SELECT is supported for EXPLAIN query");
			const { optimize, json, ...options } = readSettings(settings, "PLAN", planSettings);
			let plan = await (await interpretQuery(query, context, { isExplain: true })).plan();
			if (optimize) plan = await completePlan(plan, context);
			return json ? [explainPlanJson(plan, options)] : explainPlan(plan, options);
		}
		case "pipeline": {
			if (query?.kind !== "union") {
				throw new DbError("INCORRECT_QUERY", "Only SELECT and INSERT is supported for EXPLAIN PIPELINE query");
			}
			const { graph, header } = readSettings(settings, "PIPELINE", { header: false, graph: false, compact: true });
			if (graph) throw new DbError("NOT_IMPLEMENTED", "EXPLAIN PIPELINE graph = 1 is not supported");
			const plan = await (await interpretQuery(query, context, { isExplain: true })).plan();
			return explainPipeline(await completePlan(plan, context), context, { header });
		}
		case "estimate":
			if (query?.kind !== "union") throw new DbError("INCORRECT_QUERY", "Only SELECT is supported for EXPLAIN ESTIMATE query");
			throw new DbError("NOT_IMPLEMENTED", "EXPLAIN ESTIMATE is not supported");
		case "table_override": {
			const { name } = explained.tableFunction!;
			throw new DbError("INCORRECT_QUERY", `EXPLAIN is not supported for the ${name}() function`);
		}
		case "current_transaction":
			forbidSettings(explained, "CURRENT TRANSACTION");
			return ["<no current transaction>"];
	}
}

registerStatement("explain", async (query, context) => {
	const lines = await explain(query, context);
	return rowsOf(new Block([{ name: "explain", type: types.string, column: types.string.columnOf(lines) }], lines.length));
});
