import assert from "node:assert/strict";
import type { NameAndType } from "../../src/common/block.ts";
import { stringToBytes } from "../../src/common/bstr.ts";
import { ByteReader } from "../../src/common/bytes.ts";
import { DbError } from "../../src/common/errors.ts";
import { Settings } from "../../src/common/settings.ts";
import "../../src/aggregates/index.ts";
import type { FunctionDefinition } from "../../src/functions/function.ts";
import "../../src/functions/arrays/index.ts";
import "../../src/functions/core/index.ts";
import "../../src/functions/text/index.ts";
import type { QueryContext } from "../../src/interpreter/context.ts";
import { valueToLiteral } from "../../src/interpreter/literal.ts";
import {
	applyWithAlias,
	applyWithGlobal,
	applyWithSubquery,
	collectAggregates,
	collectArrayJoin,
	collectRequiredColumns,
	collectWindowFunctions,
	moveToPrewhere,
	normalizeQuery,
	normalizeUnions,
	optimizeConditions,
	optimizeCounts,
	optimizeLogicalExpressions,
	optimizeQuery,
	type ParseValue,
	pushPredicatesDown,
	type RewriteContext,
	repeatPrewhere,
	replaceQueryParameters,
	resolveJoinStrictness,
	rewriteJoins,
	separateIntersectExcept,
	translateQualifiedNames,
} from "../../src/interpreter/rewrite/index.ts";
import { QueryRewriteContext } from "../../src/interpreter/rewrite-context.ts";
import type { TableColumns } from "../../src/interpreter/tables.ts";
import {
	type Expression,
	type FunctionCall,
	formatNode,
	parseExpression,
	parseStatement,
	type SelectQuery,
	type SelectUnion,
	type TableExpression,
} from "../../src/parser/index.ts";
import { formatSettingsFrom, getSerialization } from "../../src/serialization/index.ts";
import { ColumnsDescription } from "../../src/storage/columns.ts";
import type { ColumnSize, ConstraintDescription, KeyDescription, TableMetadata } from "../../src/storage/table.ts";
import { type DataType, parseType } from "../../src/types/index.ts";

/** Rewrites queries over two tables without an engine. The expected texts in the tests are from `EXPLAIN SYNTAX` of a real Proton. */

const columnsOf = (list: Record<string, string>): NameAndType[] =>
	Object.entries(list).map(([name, type]) => ({ name, type: parseType(type) }));

const tables: Record<string, NameAndType[]> = {
	t: columnsOf({ a: "uint64", b: "uint32", s: "string", n: "nullable(int32)", arr: "array(uint8)", tup: "tuple(x uint8, y string)" }),
	u: columnsOf({ a: "uint64", c: "string" }),
	one: columnsOf({ dummy: "uint8" }),
	pw: columnsOf({ a: "uint64", b: "uint32", s: "string", big: "string", f: "float64" }),
	cs: columnsOf({ a: "uint64", b: "uint32", c: "uint64", s: "string" }),
};

/** Sizes of the columns of `pw`, compressed and not. */
const columnSizes = new Map<string, ColumnSize>(
	Object.entries({ a: [80112, 160000], b: [490, 90027], s: [553, 58000], big: [480918, 1960170], f: [80297, 160000] }).map(
		([name, [compressed, uncompressed]]) => [name, { compressed, uncompressed } as ColumnSize],
	),
);

const constraints = ["b > 5", "a = c", "c > 0"].map(
	(text) => ({ definition: { expression: parseExpression(text) } }) as ConstraintDescription,
);

/** The primary key of `pw` and `cs`. */
const keyOf: Record<string, string> = { pw: "a", cs: "b" };

const functions: Record<string, string> = {
	rw_linear: "(x, k, b) -> k * x + b",
	rw_twice: "x -> rw_linear(x, 2, 0)",
	rw_const: "() -> 42",
	rw_agg: "x -> sum(x) / count()",
	rw_alias: "x -> (x + 1 as y) * y",
	rw_ping: "x -> rw_pong(x)",
	rw_pong: "x -> rw_ping(x) + 1",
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

	override sqlFunction(name: string): FunctionCall | undefined {
		const text = functions[name];
		return text ? (parseExpression(text) as FunctionCall) : undefined;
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

function metadataOf(columns: readonly NameAndType[], table: string): TableMetadata {
	const names = keyOf[table] ? [keyOf[table]] : [];
	const expressions = names.map((name): Expression => ({ kind: "identifier", parts: [name] }));
	const key = { expressions, names, actions: { requiredNames: names } } as unknown as KeyDescription;
	return {
		columns: new ColumnsDescription(columns.map((column) => ({ ...column, comment: "" }))),
		...(names.length && { sortingKey: key, primaryKey: key }),
		...(table === "cs" && { constraints }),
		comment: "",
		settings: [],
		version: 0,
	};
}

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
	const table = first?.table?.parts.at(-1) ?? "";
	const metadata = metadataOf(left!.columns, table);
	optimizeQuery(select, { tables: found, metadata, supportsSubcolumns: true, remote: false }, context);
	collectArrayJoin(select, aliases, left!.columns);
	resolveJoinStrictness(select, context);
	collectAggregates(select, context);
	collectWindowFunctions(select, context);
	if (second?.subquery) analyzeUnion(second.subquery.query, context);
	if (first?.subquery && changed) analyzeUnion(first.subquery.query, context);
	if (table === "pw" && !second && !first?.final) {
		const queriedColumns = [...collectRequiredColumns(select).names];
		moveToPrewhere(select, { metadata, columnSizes, queriedColumns }, context);
	}
	repeatPrewhere(select);
	// Conditions that are never true are written like this when a query is planned.
	if (select.where && formatNode(select.where) === "0") select.where = { kind: "literal", value: { type: "bool", value: false } };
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

/** Values of query parameters are written as in the TSV format. */
const parseValue: ParseValue = (text, typeName) => {
	const type = parseType(typeName);
	const builder = type.builder();
	const input = new ByteReader(stringToBytes(text));
	getSerialization(type).readText("escaped", input, builder, formatSettingsFrom(new Settings()));
	return { value: valueToLiteral(builder.finish().get(0), type)!, length: input.position };
};

/**
 * Compares queries with what they become: the text, or the code and the text of the error.
 * The options are settings, and with `param_` in front the parameters of the query.
 */
export function check(...cases: readonly [sql: string, expected: string, options?: Record<string, string>][]): void {
	for (const [sql, expected, options] of cases) {
		let result: string;
		try {
			result = rewritten(sql, options);
		} catch (error) {
			if (!(error instanceof DbError)) throw error;
			result = `${error.code}: ${error.message}`;
		}
		assert.equal(result, expected, sql);
	}
}

/** What a query looks like when it is planned. */
export function rewritten(sql: string, options: Record<string, string> = {}): string {
	const settings = Object.entries(options).filter(([name]) => !name.startsWith("param_"));
	const parameters = Object.entries(options).filter(([name]) => name.startsWith("param_"));
	const context = contextWith(Object.fromEntries(settings));
	const query = parseStatement(sql) as SelectUnion;
	if (parameters.length) {
		replaceQueryParameters(query, new Map(parameters.map(([name, value]) => [name.slice("param_".length), value])), parseValue);
	}
	applyWithGlobal(query);
	separateIntersectExcept(query);
	normalizeUnions(query, context.settings.string("union_default_mode"));
	analyzeUnion(query, context, false);
	return renumber(formatNode(query));
}
