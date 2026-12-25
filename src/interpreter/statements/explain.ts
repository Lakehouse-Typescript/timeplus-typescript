import { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { ExplainQuery, LiteralValue, SelectQuery, SelectUnion, SettingChange, Statement } from "../../parser/ast.ts";
import { type AnyNode, dumpTree, formatLiteral, formatNode, statementTree, walk } from "../../parser/index.ts";
import { explainPipeline, explainPlan, explainPlanJson } from "../../processors/explain.ts";
import { findKeyFilters } from "../../processors/optimizations/index.ts";
import { PipelineGraph } from "../../processors/pipeline-graph.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { checkArguments } from "../../processors/steps/expression.ts";
import { ReadFromMergeTree } from "../../storage/mergetree/read-step.ts";
import { RowsTable } from "../../storage/rows-table.ts";
import { registerTableFunctions } from "../../storage/table-functions/registry.ts";
import { types } from "../../types/index.ts";
import type { QueryContext } from "../context.ts";
import { applySettingsOf, registerStatement } from "../execute.ts";
import { interpretQuery, type SelectOptions } from "../query.ts";
import { completePlan } from "../run-query.ts";
import { type SelectInterpreter, showView } from "../select.ts";
import { rowsOf } from "./common.ts";
import { explainInsert } from "./insert.ts";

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
		const isShownAsCall = select.from?.some((element) => element.kind === "table" && element.table.func?.name === "view");
		if (table?.inlineQuery && viewQuery && !isShownAsCall) showView(select, viewQuery);
	}
	return formatNode(query, { multiline: true });
}

/** The plan of a query that will not run. */
async function planOf(query: SelectUnion, context: QueryContext, options: Partial<SelectOptions> = {}): Promise<PlanStep> {
	const plan = await (await interpretQuery(query, context, options)).plan();
	checkArguments(plan);
	return plan;
}

const namesOfEstimate = ["database", "table", "parts", "rows", "marks"] as const;

/** What a query would read of each table with parts. */
async function explainEstimate(query: SelectUnion, context: QueryContext): Promise<Block> {
	const plan = await completePlan(await planOf(query, context), context);
	const estimates = new Map<string, { database: string; table: string; parts: number; rows: number; marks: number }>();
	const visit = (step: PlanStep): void => {
		if (step instanceof ReadFromMergeTree) {
			const { name } = step.source;
			const dot = name.indexOf(".");
			const known = estimates.get(name) ?? { database: name.slice(0, dot), table: name.slice(dot + 1), parts: 0, rows: 0, marks: 0 };
			const { parts, rows, marks } = step.estimate(context);
			estimates.set(name, { ...known, parts: known.parts + parts, rows: known.rows + rows, marks: known.marks + marks });
		}
		for (const input of step.inputs) visit(input);
	};
	visit(plan);
	const rows = [...estimates.values()];
	return new Block(
		namesOfEstimate.map((name) => {
			const type = name === "database" || name === "table" ? types.string : types.uint64;
			return { name, type, column: type.columnOf(rows.map((row) => (typeof row[name] === "number" ? BigInt(row[name]) : row[name]))) };
		}),
		rows.length,
	);
}

/** Finds out which parts a plan would read, if it is to tell about them. */
async function chooseParts(step: PlanStep, context: QueryContext): Promise<void> {
	for (const input of step.inputs) await chooseParts(input, context);
	if (step instanceof ReadFromMergeTree) await step.prepare(context);
}

async function explain(explained: ExplainQuery, context: QueryContext): Promise<string[] | Block> {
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
			let plan = await planOf(query, context, { isExplain: true });
			if (optimize) plan = await completePlan(plan, context, true);
			else findKeyFilters(plan);
			if (options.actions || options.indexes) await chooseParts(plan, context);
			return json ? [explainPlanJson(plan, options)] : explainPlan(plan, options);
		}
		case "pipeline": {
			if (query?.kind === "insert") return explainInsert(query, context);
			if (query?.kind !== "union") {
				throw new DbError("INCORRECT_QUERY", "Only SELECT and INSERT is supported for EXPLAIN PIPELINE query");
			}
			const { graph, header, compact } = readSettings(settings, "PIPELINE", { header: false, graph: false, compact: true });
			const plan = await completePlan(await planOf(query, context, { isExplain: true }), context);
			if (!graph) return explainPipeline(plan, context, { header });
			const pipeline = new PipelineGraph(plan, context);
			return compact ? pipeline.compactLines(header) : pipeline.lines();
		}
		case "estimate":
			if (query?.kind !== "union") throw new DbError("INCORRECT_QUERY", "Only SELECT is supported for EXPLAIN ESTIMATE query");
			readSettings(settings, "PLAN", planSettings);
			return explainEstimate(query, context);
		case "table_override": {
			const { name } = explained.tableFunction!;
			throw new DbError("INCORRECT_QUERY", `EXPLAIN is not supported for the ${name}() function`);
		}
		case "current_transaction":
			forbidSettings(explained, "CURRENT TRANSACTION");
			return ["<no current transaction>"];
	}
}

async function explainToBlock(query: ExplainQuery, context: QueryContext): Promise<Block> {
	const result = await explain(query, context);
	if (result instanceof Block) return result;
	return new Block([{ name: "explain", type: types.string, column: types.string.columnOf(result) }], result.length);
}

registerStatement("explain", async (query, context) => rowsOf(await explainToBlock(query, context)));

registerTableFunctions({
	name: "viewExplain",
	async execute({ name, args }, context) {
		const [query] = args;
		if (args.length !== 1) {
			throw new DbError("BAD_ARGUMENTS", `Table function '${name}' cannot be called directly, use \`SELECT * FROM (EXPLAIN ...)\` syntax`);
		}
		if (query!.kind !== "explain") {
			throw new DbError("BAD_ARGUMENTS", `Table function '${name}' requires a explain query argument, got '${formatNode(query!)}'`);
		}
		const inner = context.child();
		applySettingsOf(query, inner);
		return RowsTable.of({ database: "_table_function", name }, await explainToBlock(query, inner), name);
	},
});
