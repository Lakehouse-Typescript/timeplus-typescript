import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { formatNames } from "../common/hints.ts";
import type { Expression, FunctionCall, SelectQuery, SelectUnion } from "../parser/ast.ts";
import { cloneNode, formatNode } from "../parser/index.ts";
import type { ColumnSize, Table } from "../storage/table.ts";
import type { DataType } from "../types/index.ts";
import { maximumSize } from "../types/memory-size.ts";
import { findSubcolumn, hasDynamicSubcolumns } from "../types/subcolumns.ts";
import type { ActionsDag } from "./actions.ts";
import { evaluateSync } from "./constant.ts";
import type { QueryContext } from "./context.ts";
import { buildExpressions, type ExpressionOptions } from "./expression.ts";
import { findTable, resolveTableId } from "./find-table.ts";
import { collectJoinKeys } from "./join-keys.ts";
import { withSubcolumns } from "./joined-tables.ts";
import { describeQuery, type SelectOptions } from "./query.ts";
import {
	type ArrayJoinNames,
	assertNoAggregates,
	collectAggregates,
	collectArrayJoin,
	collectRequiredColumns,
	collectWindowFunctions,
	joinOf,
	markAfterWindow,
	markLegacyTuples,
	normalizeQuery,
	optimizeConditions,
	optimizeCounts,
	optimizeLogicalExpressions,
	optimizeQuery,
	type PushedDown,
	pushPredicatesDown,
	type Rewritable,
	type RewriteContext,
	removeUnneededColumns,
	renameDuplicatedColumns,
	replaceAliasColumns,
	resolveJoinStrictness,
	rewritePartitionBy,
	shareJsonValues,
	translateQualifiedNames,
} from "./rewrite/index.ts";
import { deltaColumn } from "./rewrite/walk.ts";
import { replaceScalarSubqueries } from "./scalars.ts";
import type { TableJoin } from "./table-join.ts";
import { type Aliases, type TableColumns, tablePrefix } from "./tables.ts";

/** Finds out what the names in a query mean, and which columns have to be read. */

/** Virtual columns that are the same for all rows of a part of a partitioned table. */
const partColumns = ["_part", "_partition_id", "_part_uuid", "_partition_value"];

/** What a query reads from. */
export interface Source {
	/** Columns of a subquery, or those of the table that are known to be needed. */
	readonly columns: Header;
	readonly table: Table | undefined;
}

export interface ResolveOptions extends SelectOptions {
	/** Columns of the result that somebody wants; empty for all. */
	readonly required: readonly string[];
	readonly streaming: boolean;
	readonly changelogInput: boolean;
	readonly changelogOutput: boolean;
}

export interface ResolvedQuery {
	/** Columns to read. */
	readonly columns: Header;
	/** The same before alias columns were replaced by what they stand for. */
	readonly columnsWithAliases: readonly string[];
	readonly aliases: Aliases;
	readonly arrayJoin: ArrayJoinNames;
	readonly aggregates: readonly FunctionCall[];
	readonly windowFunctions: readonly FunctionCall[];
	readonly afterWindow: readonly FunctionCall[];
	/** No column of the table is asked for, only the number of its rows. */
	readonly onlyCounts: boolean;
	/** The query names columns of the table. */
	readonly namesColumns: boolean;
	/** Conditions went from the query into its subqueries. */
	readonly pushedDown: PushedDown;
}

function unique(columns: Iterable<NameAndType>): NameAndType[] {
	const names = new Set<string>();
	return Array.from(columns).filter(({ name }) => !names.has(name) && names.add(name));
}

/** All columns that a query may name without saying where they are from. */
function sourceColumns({ columns, table }: Source, withSpecial: boolean): NameAndType[] {
	if (!table) return unique([...columns, ...withSubcolumns(columns)]);
	const description = table.queryMetadata.columns;
	const own = Array.from(withSpecial ? description.all : description.physical, ({ name, type }) => ({ name, type }));
	return unique([...columns, ...own, ...(table.features.subcolumns ? withSubcolumns(own) : [])]);
}

/** The column that is read if only the number of rows is of interest. */
function cheapestColumn(columns: Header, table: Table | undefined): string | undefined {
	if (table?.preferredColumn) return table.preferredColumn;
	const isWhole = ({ name }: NameAndType): boolean => !name.includes(".") || (table?.queryMetadata.columns.has(name) ?? true);
	const known: ReadonlyMap<string, ColumnSize> = table?.columnSizes() ?? new Map();
	let best: { name: string; size: readonly number[] } | undefined;
	for (const { name, type } of columns) {
		const size = known.get(name);
		if (known.size > 0 ? !size : !isWhole({ name, type })) continue;
		const candidate = [size?.compressed ?? 0, maximumSize(type) ?? 100, size?.uncompressed ?? 0];
		const difference = best && candidate.map((part, i) => part - best!.size[i]!).find((part) => part !== 0);
		if (!best || difference! < 0) best = { name, size: candidate };
	}
	return best?.name;
}

const quoted = (names: Iterable<string>): string => Array.from(names, (name) => ` '${name}'`).join("");

/** Finds the columns that an expression needs, and says which of them have to be read. */
class ColumnCollector {
	readonly #available: readonly NameAndType[];
	readonly #ordinary: readonly NameAndType[];
	readonly #table: Table | undefined;
	columns: readonly NameAndType[] = [];
	onlyCounts = false;
	namesColumns = false;

	constructor(available: readonly NameAndType[], source: Source) {
		this.#available = available;
		this.#table = source.table;
		this.#ordinary = source.table ? [...source.table.queryMetadata.columns.ordinary] : available;
	}

	collect(
		query: Rewritable,
		join: TableJoin | undefined,
		arrayJoin: ArrayJoinNames | undefined,
		{ deltaIsMade = false, needed = [], text }: { deltaIsMade?: boolean; needed?: readonly string[]; text?: string | undefined } = {},
	): void {
		const isSelect = query.kind === "select";
		const found = collectRequiredColumns(query);
		const required = new Set(found.names);
		const available = new Set(this.#available.map(({ name }) => name));
		if (found.hasJoin && join) {
			for (const column of join.joinedColumns) {
				if (available.has(column.name) || !required.has(column.name)) continue;
				if (found.count(column.name) > join.countInKeys(column.name)) join.addedColumns.push(column);
				required.delete(column.name);
			}
		}
		const arrays = new Set(found.hasArrayJoin ? arrayJoin?.resultToSource.values() : []);
		for (const name of arrays) if (available.has(name)) required.add(name);
		for (const name of needed) required.add(name);

		this.namesColumns = required.size > 0;
		if (isSelect && required.size === 0) {
			this.onlyCounts = true;
			const cheapest = cheapestColumn(this.#available, this.#table);
			if (cheapest) required.add(cheapest);
		} else if (isSelect && !found.hasArrayJoin) {
			const partition = this.#table?.queryMetadata.partitionKey?.actions.requiredNames;
			this.onlyCounts = partition !== undefined && [...required].every((name) => partition.includes(name) || partColumns.includes(name));
		} else this.onlyCounts = false;

		const columns = this.#available.filter(({ name }) => required.has(name));
		const unknown = new Set([...required].filter((name) => !available.has(name)));
		for (const name of unknown) {
			const column = this.#table?.virtuals.find((virtual) => virtual.name === name) ?? this.#dynamicSubcolumn(name);
			if (column) columns.push(column);
			if (column || (deltaIsMade && name === deltaColumn)) unknown.delete(name);
		}
		if (unknown.size > 0)
			this.#fail(unknown, found.names, text ?? formatNode(query, { multiline: true }), found.hasJoin ? join : undefined, arrays);
		this.columns = columns;
	}

	#dynamicSubcolumn(name: string): NameAndType | undefined {
		const dot = name.indexOf(".");
		const column = dot > 0 && this.#ordinary.find((candidate) => candidate.name === name.slice(0, dot));
		if (!column || !hasDynamicSubcolumns(column.type)) return undefined;
		const part = findSubcolumn(column.type, name.slice(dot + 1));
		return part && { name, type: part.type };
	}

	#fail(
		unknown: Iterable<string>,
		required: ReadonlySet<string>,
		text: string,
		join: TableJoin | undefined,
		arrays: ReadonlySet<string>,
	): never {
		let message = `Missing columns:${quoted(unknown)} while processing query: '${text}', required columns:${quoted(required)}`;
		if (this.#table) {
			const hints = [...required].flatMap((name) => this.#table!.columnHints(name));
			if (hints.length > 0) message += `, maybe you meant: ${formatNames(hints)}`;
		} else message += this.#available.length > 0 ? quoted(required) : ", no source columns";
		if (join) message += `, joined columns:${quoted(join.joinedColumns.map(({ name }) => name))}`;
		if (arrays.size > 0) message += `, array_join columns:${quoted(arrays)}`;
		throw new DbError("UNKNOWN_IDENTIFIER", message);
	}
}

/** Rewrites a query until each name in it is a column. The query is changed in place. */
export async function resolveSelect(
	select: SelectQuery,
	source: Source,
	tables: readonly TableColumns[],
	join: TableJoin | undefined,
	options: ResolveOptions,
	context: QueryContext,
	rewriteContext: RewriteContext,
): Promise<ResolvedQuery> {
	const { settings } = context;
	const { table } = source;
	const available = sourceColumns(source, true);
	const names = new Set(available.map(({ name }) => name));

	join?.reset();
	if (options.streaming) rewritePartitionBy(select, rewriteContext);
	if (options.removeDuplicates) renameDuplicatedColumns(select);
	if (settings.bool("optimize_normalize_count_variants")) optimizeCounts(select);
	if (join) {
		const right = tables[1]!;
		join.setJoinedColumns([...right.columns, ...right.hidden], names, tablePrefix(right.table));
		join.emitChangelog = options.changelogInput;
	}
	shareJsonValues(select);
	translateQualifiedNames(select, names, tables, tables.length > 1 && options.changelogInput);
	optimizeLogicalExpressions(select, rewriteContext);
	const allNames = new Set(names);
	for (const { name } of join?.joinedColumns ?? []) allNames.add(name);
	const { aliases } = normalizeQuery(select, allNames, rewriteContext, {
		ignoreAlias: options.ignoreAlias,
		allowSelfAliases: true,
		keepParameters: options.parameterizedView,
	});
	removeUnneededColumns(select, options.required, options.removeDuplicates, rewriteContext);
	await replaceScalarSubqueries(select, context, options);
	if (settings.bool("legacy_column_name_of_tuple_literal")) markLegacyTuples(select);
	const resultNames = await namesOfUnions(select, context, options);
	const pushDownOptions = {
		tables,
		resultNames: (query: SelectQuery) => resultNames.get(query) ?? [],
		viewQuery: (node: Expression) => {
			const view = node.kind === "identifier" ? findTable(resolveTableId(node, context), context)?.inlineQuery : undefined;
			return view && cloneNode(view);
		},
	};
	const pushed = pushPredicatesDown(select, pushDownOptions, rewriteContext);
	optimizeConditions(select, aliases, rewriteContext);
	if (!options.ignoreOptimizations) {
		optimizeQuery(
			select,
			{
				tables,
				metadata: table?.queryMetadata,
				supportsSubcolumns: table?.features.subcolumns ?? false,
				remote: table?.features.external ?? false,
				columnSizes: table?.columnSizes() ?? new Map(),
			},
			rewriteContext,
		);
	}
	const arrayJoin = collectArrayJoin(select, aliases, available);
	resolveJoinStrictness(select, rewriteContext);
	const syntax = joinOf(select);
	if (join && syntax) {
		join.kind = syntax.type;
		join.strictness = syntax.strictness;
		join.using = syntax.using !== undefined;
		join.on = syntax.on !== undefined;
		collectJoinKeys(join, syntax, tables, aliases, settings, (on) => {
			const constant = tryEvaluate(on, context);
			if (!constant || !["uint8", "bool", "nothing", "nullable"].includes(constant.type.id)) return undefined;
			return Boolean(constant.value);
		});
	}

	const collector = new ColumnCollector(available, source);
	const findCalls = () => {
		const calls = {
			aggregates: collectAggregates(select, rewriteContext),
			windowFunctions: collectWindowFunctions(select, rewriteContext),
			afterWindow: markAfterWindow(select),
		};
		join?.addedColumns.splice(0);
		collector.collect(select, join, arrayJoin, {
			deltaIsMade: options.changelogOutput && calls.aggregates.length > 0,
			needed: table?.windowColumns ?? [],
		});
		return calls;
	};
	let calls = findCalls();
	const columnsWithAliases = collector.columns.map(({ name }) => name);
	const { namesColumns } = collector;
	if (join) join.tables = tables;
	if (settings.bool("optimize_respect_aliases") && table) {
		if (replaceAliasColumns(select, table.queryMetadata.columns, arrayJoin, rewriteContext)) calls = findCalls();
	}
	const isPlain =
		!select.groupBy &&
		!select.groupingSets &&
		!select.having &&
		!select.from?.some((element) => element.kind === "table" && (element.table.sample || element.table.final));
	const onlyCounts =
		collector.onlyCounts && settings.bool("optimize_trivial_count_query") && isPlain && (tables.length < 2 || join?.kind === "left");
	return { columns: collector.columns, columnsWithAliases, aliases, arrayJoin, ...calls, onlyCounts, namesColumns, pushedDown: pushed };
}

/** Names of the columns of all but the first queries of unions in `FROM`, for which conditions have to be renamed. */
async function namesOfUnions(select: SelectQuery, context: QueryContext, options: SelectOptions): Promise<Map<SelectQuery, string[]>> {
	const names = new Map<SelectQuery, string[]>();
	if (!select.where && !select.prewhere && !select.having) return names;
	const visit = async (union: SelectUnion): Promise<void> => {
		for (const [i, query] of union.queries.entries()) {
			if (query.kind === "union") await visit(query);
			else if (i > 0) {
				const described = await describeQuery(query, formatNode(query), context, { parameterizedView: options.parameterizedView });
				names.set(
					query,
					described.header.map(({ name }) => name),
				);
			}
		}
	};
	for (const element of select.from ?? [])
		if (element.kind === "table" && element.table.subquery) await visit(element.table.subquery.query);
	return names;
}

function tryEvaluate(node: Expression, context: QueryContext): { type: DataType; value: unknown } | undefined {
	try {
		return evaluateSync(node, context);
	} catch {
		return undefined;
	}
}

export interface ExpressionsOptions extends Pick<ExpressionOptions, "sets" | "noSubqueries" | "parameterizedView"> {
	readonly table?: Table | undefined;
	readonly allowAggregates?: boolean;
	/** `x + 1 AS x` means the column inside. The default is `true`. */
	readonly allowSelfAliases?: boolean;
	/** Give columns the names of aliases. */
	readonly aliases?: boolean;
	/** Give nothing but the results of the expressions. */
	readonly project?: boolean;
	/** Scalar subqueries get values that only have the right type. */
	readonly onlyAnalyze?: boolean;
	/** What errors show as the query. */
	readonly text?: string;
}

/** Rewrites expressions that stand alone, such as defaults, keys and conditions of tables, and says how to compute them. */
export async function resolveExpressions(
	list: readonly Expression[],
	columns: Header,
	context: QueryContext,
	rewriteContext: RewriteContext,
	options: ExpressionsOptions = {},
): Promise<{ actions: ActionsDag; required: Header; expressions: Expression[] }> {
	const { settings } = context;
	const source = { columns, table: options.table };
	const available = sourceColumns(source, false);
	const names = new Set(available.map(({ name }) => name));
	const needed = new Set<string>();
	const expressions: Expression[] = [];
	for (const node of list) {
		const normalized = normalizeQuery(node, names, rewriteContext, {
			allowSelfAliases: options.allowSelfAliases ?? true,
			keepParameters: options.parameterizedView ?? false,
		});
		let expression = await replaceScalarSubqueries(normalized.query as Expression, context, {
			depth: 0,
			onlyAnalyze: options.onlyAnalyze ?? false,
			parameterizedView: options.parameterizedView ?? false,
		});
		if (settings.bool("legacy_column_name_of_tuple_literal")) markLegacyTuples(expression);
		expression = optimizeConditions(expression, normalized.aliases, rewriteContext) as Expression;
		if (!options.allowAggregates) assertNoAggregates(expression, "in wrong place", rewriteContext);
		const collector = new ColumnCollector(available, source);
		collector.collect(expression, undefined, undefined, { text: options.text });
		for (const { name } of collector.columns) needed.add(name);
		expressions.push(expression);
	}
	const extra = [...needed].filter((name) => !names.has(name));
	const virtuals = (options.table?.virtuals ?? []).filter(({ name }) => extra.includes(name));
	const required = [...available, ...virtuals].filter(({ name }) => needed.has(name));
	const { sets, noSubqueries = false, parameterizedView = false, aliases = false, project = false } = options;
	const actions = buildExpressions(expressions, required, context, { sets, noSubqueries, parameterizedView, aliases, project });
	return { actions, required, expressions };
}
