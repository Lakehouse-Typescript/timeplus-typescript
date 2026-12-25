import assert from "node:assert/strict";
import type { NameAndType } from "../../src/common/block.ts";
import { DbError } from "../../src/common/errors.ts";
import { Settings } from "../../src/common/settings.ts";
import "../../src/aggregates/index.ts";
import type { FunctionDefinition } from "../../src/functions/function.ts";
import "../../src/functions/core/index.ts";
import type { QueryContext } from "../../src/interpreter/context.ts";
import {
	applyWithAlias,
	applyWithGlobal,
	applyWithSubquery,
	collectAggregates,
	collectArrayJoin,
	collectWindowFunctions,
	normalizeQuery,
	normalizeUnions,
	optimizeConditions,
	optimizeCounts,
	optimizeLogicalExpressions,
	optimizeQuery,
	pushPredicatesDown,
	type RewriteContext,
	resolveJoinStrictness,
	rewriteJoins,
	separateIntersectExcept,
	translateQualifiedNames,
} from "../../src/interpreter/rewrite/index.ts";
import { QueryRewriteContext } from "../../src/interpreter/rewrite-context.ts";
import type { TableColumns } from "../../src/interpreter/tables.ts";
import {
	type Expression,
	formatNode,
	parseStatement,
	type SelectQuery,
	type SelectUnion,
	type TableExpression,
} from "../../src/parser/index.ts";
import { ColumnsDescription } from "../../src/storage/columns.ts";
import type { TableMetadata } from "../../src/storage/table.ts";
import { type DataType, parseType } from "../../src/types/index.ts";

/** Rewrites queries over two tables without an engine. The expected texts in the tests are from `EXPLAIN SYNTAX` of a real Proton. */

const columnsOf = (list: Record<string, string>): NameAndType[] =>
	Object.entries(list).map(([name, type]) => ({ name, type: parseType(type) }));

const tables: Record<string, NameAndType[]> = {
	t: columnsOf({ a: "uint64", b: "uint32", s: "string", n: "nullable(int32)", arr: "array(uint8)", tup: "tuple(x uint8, y string)" }),
	u: columnsOf({ a: "uint64", c: "string" }),
	one: columnsOf({ dummy: "uint8" }),
};

/** What functions are like that may not be there without the rest of the engine. */
const traits: Record<string, Partial<FunctionDefinition>> = {
	negate: { injective: true, monotonicity: () => ({ increasing: false }) },
	to_string: { injective: true },
	rand: { deterministicInQuery: false, deterministic: false },
};

class TestContext extends QueryRewriteContext {
	override findFunction(name: string): FunctionDefinition | undefined {
		const found = super.findFunction(name);
		const own = traits[found?.name ?? name];
		return own ? ({ name, ...found, ...own } as FunctionDefinition) : found;
	}

	override typeOf(expression: Expression, columns: Iterable<NameAndType>): DataType {
		try {
			return super.typeOf(expression, columns);
		} catch {
			return parseType("uint64");
		}
	}
}

export function contextWith(settings: Record<string, string> = {}): RewriteContext {
	const context = { settings: new Settings(Object.entries(settings)), storage: new Map(), services: {}, timeZone: "UTC" };
	return new TestContext(context as unknown as QueryContext);
}

const metadataOf = (columns: readonly NameAndType[]): TableMetadata => ({
	columns: new ColumnsDescription(columns.map((column) => ({ ...column, comment: "" }))),
	comment: "",
	settings: [],
	version: 0,
});

function describeTable({ table, subquery, func, alias = "" }: TableExpression, context: RewriteContext): TableColumns {
	const none = { hidden: [], alias: [], materialized: [] };
	if (func) return { table: { database: "", table: "", alias }, columns: columnsOf({ number: "uint64" }), ...none };
	if (table) return { table: { database: "shop", table: table.parts.at(-1)!, alias }, columns: tables[table.parts.at(-1)!]!, ...none };
	const [query] = subquery!.query.queries as [SelectQuery];
	const own = analyzeSelect(structuredClone(query), context, true);
	const columns = query.select.length ? own.map(({ name, type }) => ({ name, type })) : [];
	return { table: { database: "", table: subquery!.cteName ?? "", alias }, columns, ...none };
}

const tableExpressions = (select: SelectQuery): TableExpression[] =>
	(select.from ?? []).flatMap((element) => (element.kind === "table" ? [element.table] : []));

/** Does to one query what is done to it before it is planned. Gives back the columns of the result. */
export function analyzeSelect(select: SelectQuery, context: RewriteContext, isSubquery = false): NameAndType[] {
	const describe = (): TableColumns[] =>
		select.from?.length
			? tableExpressions(select).map((expression) => describeTable(expression, context))
			: [{ table: { database: "", table: "", alias: "" }, columns: tables.one!, hidden: [], alias: [], materialized: [] }];
	if (!isSubquery) {
		applyWithAlias(select);
		applyWithSubquery(select);
	}
	let found = describe();
	if (found.length > 1) {
		rewriteJoins(select, found, { isSubquery }, context);
		found = describe();
	}
	const [first, second] = tableExpressions(select);
	if (first?.subquery) analyzeUnion(first.subquery.query, context);
	const [left] = found;
	const names = new Set(left!.columns.map(({ name }) => name));
	optimizeCounts(select);
	translateQualifiedNames(select, names, found);
	optimizeLogicalExpressions(select, context);
	// Columns of the right table that have the name of one on the left can only be asked for with the table.
	const all = [...left!.columns];
	for (const { columns, table } of found.slice(1)) {
		for (const { name, type } of columns) all.push({ name: names.has(name) ? `${table.alias || table.table}.${name}` : name, type });
	}
	for (const { name } of all) names.add(name);
	const { aliases } = normalizeQuery(select, names, context);
	const resultNames = (query: SelectQuery): string[] =>
		query.select.map((node) => node.alias || (node.kind === "identifier" ? node.parts.at(-1)! : formatNode(node)));
	const { changed } = pushPredicatesDown(select, { tables: found, resultNames }, context);
	optimizeConditions(select, aliases, context);
	const metadata = metadataOf(left!.columns);
	optimizeQuery(select, { tables: found, metadata, supportsSubcolumns: true, remote: false }, context);
	collectArrayJoin(select, aliases, left!.columns);
	resolveJoinStrictness(select, context);
	collectAggregates(select, context);
	collectWindowFunctions(select, context);
	if (second?.subquery) analyzeUnion(second.subquery.query, context);
	if (first?.subquery && changed) analyzeUnion(first.subquery.query, context);
	return resultNames(select).map((name, i) => ({
		name,
		get type() {
			return context.typeOf({ ...select.select[i]!, alias: "" }, all);
		},
	}));
}

function analyzeUnion({ queries }: SelectUnion, context: RewriteContext, isSubquery = true): void {
	for (const query of queries) {
		if (query.kind === "union") analyzeUnion(query, context, isSubquery);
		else analyzeSelect(query, context, isSubquery);
	}
}

/** Numbers of made-up names start with 1 in each query. */
const renumber = (text: string): string => {
	const numbers = new Map<string, number>();
	return text.replace(/_subquery(\d+)/g, (_, number: string) => {
		if (!numbers.has(number)) numbers.set(number, numbers.size + 1);
		return `_subquery${numbers.get(number)}`;
	});
};

/** Compares queries with what they become: the text, or the code and the text of the error. */
export function check(...cases: readonly [sql: string, expected: string, settings?: Record<string, string>][]): void {
	for (const [sql, expected, settings] of cases) {
		let result: string;
		try {
			result = rewritten(sql, settings);
		} catch (error) {
			if (!(error instanceof DbError)) throw error;
			result = `${error.code}: ${error.message}`;
		}
		assert.equal(result, expected, sql);
	}
}

/** What a query looks like when it is planned. */
export function rewritten(sql: string, settings: Record<string, string> = {}): string {
	const context = contextWith(settings);
	const query = parseStatement(sql) as SelectUnion;
	applyWithGlobal(query);
	separateIntersectExcept(query);
	normalizeUnions(query, context.settings.string("union_default_mode"));
	analyzeUnion(query, context, false);
	return renumber(formatNode(query));
}
