import type { Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { Expression, SelectQuery, SelectUnion, TableExpression } from "../parser/ast.ts";
import { cloneNode, formatNode, parseExpression } from "../parser/index.ts";
import type { PlanStep } from "../processors/plan.ts";
import type { Table } from "../storage/table.ts";
import { type Analysis, type FilterAnalysis, QueryAnalyzer } from "./analyzer.ts";
import type { QueryContext } from "./context.ts";
import { JoinPlan } from "./join-plan.ts";
import { JoinedTables } from "./joined-tables.ts";
import { describeQuery, type QueryInterpreter, type RowSemantic, type SelectOptions } from "./query.ts";
import { type ResolvedQuery, resolveSelect } from "./resolve.ts";
import {
	applyEmitLast,
	applyWithAlias,
	applyWithSubquery,
	checkEmit,
	moveToPrewhere,
	type RewriteContext,
	repeatPrewhere,
	resolveJoinStrictness,
	rewriteJoins,
	unnestSubqueries,
} from "./rewrite/index.ts";
import { QueryRewriteContext } from "./rewrite-context.ts";
import { planSelect } from "./select-plan.ts";
import { PreparedSets } from "./set.ts";
import { applySettings } from "./setting-changes.ts";
import { prepareSets, subqueryContext } from "./subquery.ts";
import type { TableJoin } from "./table-join.ts";
import { columnsOf, planReading, type ReadingPlan, resolveFilter } from "./table-reading.ts";
import { tablePrefix } from "./tables.ts";

export interface SelectInput {
	/** Columns of the result that are wanted; all if it is empty. */
	readonly required?: readonly string[];
	/** Rows to work on in place of the first table. */
	readonly rows?: PlanStep | undefined;
	/** The table to read, whatever `FROM` says. */
	readonly table?: Table | undefined;
}

/** Tables with facts about quotas can be read when a quota is used up. */
const withoutLimits = new Set(["quotas", "quota_limits", "quota_usage", "quotas_usage", "one"]);

/** One query after its analysis, with all that is needed to plan it. */
export interface PreparedSelect {
	readonly select: SelectQuery;
	readonly context: QueryContext;
	readonly rewriteContext: RewriteContext;
	readonly options: SelectOptions;
	/** What the rows come from: a table, a subquery or rows that are there already. */
	readonly table: Table | undefined;
	readonly subquery: SelectUnion | undefined;
	readonly rows: PlanStep | undefined;
	readonly streaming: boolean;
	/** The query of a view, with conditions of this query in it. */
	readonly viewQuery: SelectUnion | undefined;
	readonly resolved: ResolvedQuery;
	readonly analyzer: QueryAnalyzer;
	readonly analysis: Analysis;
	readonly joinPlan: JoinPlan | undefined;
	readonly sets: PreparedSets;
	/** Columns of the first table that are needed. */
	readonly source: Header;
	readonly reading: ReadingPlan;
	readonly additionalFilter: FilterAnalysis | undefined;
	readonly header: Header;
}

/** One `SELECT` without unions. */
export class SelectInterpreter implements QueryInterpreter {
	readonly prepared: PreparedSelect;
	readonly ignoresLimits: boolean;
	readonly ignoresQuota: boolean;
	readonly semantic: RowSemantic;

	private constructor(prepared: PreparedSelect, ignoresLimits: boolean) {
		this.prepared = prepared;
		this.ignoresLimits = ignoresLimits || prepared.options.ignoreLimits;
		this.ignoresQuota = ignoresLimits || prepared.options.ignoreQuota;
		this.semantic = { storage: "append", streaming: prepared.streaming };
	}

	static async create(
		query: SelectQuery,
		parent: QueryContext,
		options: SelectOptions,
		input: SelectInput = {},
	): Promise<SelectInterpreter> {
		const context = parent.child();
		const analysis = new SelectAnalysis(options.modifyInPlace ? query : cloneNode(query), context, options, input);
		await analysis.run();
		return new SelectInterpreter(analysis.prepared!, analysis.ignoresLimits);
	}

	get header(): Header {
		return this.prepared.header;
	}

	get hasAggregation(): boolean {
		return this.prepared.analyzer.hasAggregation;
	}

	get hasGlobalStreamingAggregation(): boolean {
		return this.prepared.streaming && this.hasAggregation;
	}

	ignoreTotals(): void {
		delete this.prepared.select.withTotals;
	}

	plan(): Promise<PlanStep> {
		return planSelect(this.prepared);
	}
}

/** Takes one query from its tree to {@link PreparedSelect}. */
class SelectAnalysis {
	readonly #select: SelectQuery;
	readonly #context: QueryContext;
	readonly #options: SelectOptions;
	readonly #input: SelectInput;
	readonly #rewrite: QueryRewriteContext;
	readonly #tables: JoinedTables;
	#table: Table | undefined;
	#subquery: SelectUnion | undefined;
	#subqueryHeader: Header = [];
	#streaming = false;
	#join: TableJoin | undefined;
	#sets = new PreparedSets();
	#rowPolicy: Expression | undefined;
	#extraCondition: Expression | undefined;
	ignoresLimits = false;
	prepared: PreparedSelect | undefined;

	constructor(select: SelectQuery, context: QueryContext, options: SelectOptions, input: SelectInput) {
		this.#select = select;
		this.#context = context;
		this.#options = options;
		this.#input = input;
		this.#rewrite = new QueryRewriteContext(context);
		this.#prepareTree();
		this.#tables = new JoinedTables(select, subqueryContext(context), options);
	}

	get #settings() {
		return this.#context.settings;
	}

	/** All that is done before the tables are known. */
	#prepareTree(): void {
		const select = this.#select;
		resolveJoinStrictness(select, this.#rewrite);
		applySettings(select.settings, this.#context);
		const depth = this.#settings.number("max_subquery_depth");
		if (depth > 0 && this.#options.depth > depth) {
			throw new DbError("TOO_DEEP_SUBQUERIES", `Too deep subqueries. Maximum: ${depth}`);
		}
		if (!this.#options.isSubquery) {
			if (this.#settings.bool("enable_global_with_statement")) applyWithAlias(select);
			applyWithSubquery(select);
		}
		if (this.#settings.bool("unnest_subqueries")) unnestSubqueries(select);
		checkEmit(select);
		applyEmitLast(select, this.#rewrite);
	}

	async run(): Promise<void> {
		const { rows } = this.#input;
		await this.#resolveTables();
		this.#join = this.#tables.makeJoin(this.#select);
		if (this.#table) this.#checkTable(this.#table);

		const movesToPrewhere = this.#movesToPrewhere();
		let analysis = await this.#analyze(movesToPrewhere);
		const { prewhere, where } = analysis.analysis;
		if (prewhere?.constant !== undefined || where?.constant !== undefined) {
			// Conditions that are the same for all rows go away, or let no row through.
			if (prewhere?.constant !== undefined) this.#setCondition("prewhere", prewhere.constant);
			if (where?.constant !== undefined) this.#setCondition("where", where.constant);
			analysis = await this.#analyze(false);
		}

		const table = this.#table;
		if (table && !this.#input.table && !this.#tables.left?.func) {
			this.#context.engine.access?.checkSelect(
				table,
				analysis.resolved.namesColumns ? analysis.resolved.columnsWithAliases : [],
				this.#context,
			);
			this.ignoresLimits = table.id.database === "system" && withoutLimits.has(table.id.name) && this.#tables.tables.length <= 1;
		}
		const { rowFilter, ...rest } = analysis;
		const reading = table
			? await planReading(
					table,
					analysis.source,
					analysis.resolved,
					analysis.analysis,
					rowFilter,
					movesToPrewhere,
					this.#context,
					this.#rewrite,
				)
			: { columns: analysis.source, prewhere: undefined, rowFilter: undefined, aliases: undefined };
		this.prepared = {
			select: this.#select,
			context: this.#context,
			rewriteContext: this.#rewrite,
			options: this.#options,
			table,
			subquery: this.#subquery,
			rows,
			streaming: this.#streaming,
			sets: this.#sets,
			reading,
			...rest,
		};
	}

	/** Finds the tables and their columns, and makes subqueries of all but the last two if there are more. */
	async #resolveTables(): Promise<void> {
		const { rows, table } = this.#input;
		const tables = this.#tables;
		if (!rows) this.#table = table ?? (await tables.leftTable());
		if (rows || !(await tables.resolve())) tables.useColumns(this.#table, rows?.header ?? []);
		if (!rows && tables.tables.length > 1) {
			rewriteJoins(this.#select, tables.tables, { changelog: false, isSubquery: this.#options.isSubquery }, this.#rewrite);
			tables.reset(this.#select);
			await tables.resolve();
			if (this.#table && tables.leftSubquery) this.#table = undefined;
		}
		if (rows) {
			this.#subqueryHeader = rows.header;
			this.#streaming = rows.streaming;
		} else if (this.#table) this.#streaming = this.#table.readsForever(this.#context);
		else await this.#describeSubquery();
	}

	async #describeSubquery(): Promise<void> {
		this.#subquery = this.#tables.leftSubquery;
		if (!this.#subquery) return;
		const { header, semantic } = await describeQuery(this.#subquery, formatNode(this.#subquery), subqueryContext(this.#context), {
			isSubquery: true,
			depth: this.#options.depth + 1,
			parameterizedView: this.#options.parameterizedView,
		});
		this.#subqueryHeader = header.map(({ name, type }) => ({ name, type }));
		this.#streaming = semantic.streaming;
	}

	#checkTable({ id }: Table): void {
		if (id.database === "system" && !this.#settings.bool("_tp_internal_system_open_sesame")) {
			throw new DbError("DATABASE_ACCESS_DENIED", "Have no permission to access system database");
		}
		this.#rowPolicy = this.#context.engine.access?.rowFilter(id, this.#context);
		const filters = this.#settings.string("additional_table_filters");
		const target = this.#tables.tables[0]?.table;
		if (filters === "" || filters === "{}" || !target) return;
		for (const [name, condition] of parseTextMap(filters)) {
			const isMeant =
				name === target.alias ||
				(name === target.table && this.#context.currentDatabase === target.database) ||
				name === tablePrefix({ ...target, alias: "" }, false);
			if (isMeant) {
				this.#extraCondition = parseExpression(condition);
				break;
			}
		}
	}

	#movesToPrewhere(): boolean {
		const isFinal = this.#tables.left?.final ?? false;
		return this.#settings.bool("optimize_move_to_prewhere") && (!isFinal || this.#settings.bool("optimize_move_to_prewhere_if_final"));
	}

	#setCondition(clause: "where" | "prewhere", value: boolean): void {
		if (value) delete this.#select[clause];
		else this.#select[clause] = { kind: "literal", value: { type: "bool", value: false } };
	}

	/** Puts the query of a view in place of its name while the query is rewritten. Gives a function that puts the name back. */
	#showView(view: SelectUnion): () => SelectUnion {
		const element = this.#select.from?.find((candidate) => candidate.kind === "table");
		if (!element) return () => view;
		const named = element.table;
		const name = named.alias || named.table?.parts.at(-1) || (named.func?.name === "view" ? "__view" : named.func!.name);
		const { table: _table, func: _func, ...others } = named;
		const shown: TableExpression = { ...others, alias: name, subquery: { kind: "subquery", query: cloneNode(view) } };
		element.table = shown;
		return () => {
			element.table = named;
			return shown.subquery!.query;
		};
	}

	async #analyze(movesToPrewhere: boolean) {
		const select = this.#select;
		const context = this.#context;
		const options = this.#options;
		const table = this.#table;
		const required = this.#input.required ?? [];
		const isPreparedInput = this.#input.rows !== undefined;

		const inline = table?.inlineQuery;
		const hideView = inline && this.#showView(inline);
		const resolved = await resolveSelect(
			select,
			{ columns: this.#subqueryHeader, table },
			this.#tables.tables,
			this.#join,
			{ ...options, required, streaming: this.#streaming, changelogInput: false, changelogOutput: false },
			context,
			this.#rewrite,
		);
		const viewQuery = hideView?.();

		const names = resolved.columns.map(({ name }) => name);
		const left = this.#tables.left;
		if (table && left && !left.final && table.needsFinal(names)) left.final = true;
		if (movesToPrewhere && table?.features.prewhere && select.where && !select.prewhere && this.#tables.tables.length < 2) {
			const columnSizes = table.columnSizes();
			if (columnSizes.size > 0) {
				const given = { metadata: table.queryMetadata, columnSizes, queriedColumns: names, supportedColumns: table.prewhereColumns };
				moveToPrewhere(select, given, this.#rewrite);
			}
		}
		if (select.prewhere && select.where) repeatPrewhere(select);

		if (!options.onlyAnalyze) await prepareSets(select, this.#sets, context, options.depth);
		const analyzer = new QueryAnalyzer(
			{
				select,
				sourceColumns: resolved.columns,
				arrayJoin: resolved.arrayJoin.resultToSource,
				join: this.#join,
				aggregates: resolved.aggregates,
				windowFunctions: resolved.windowFunctions,
				afterWindow: resolved.afterWindow,
				changelogInput: false,
				requiredResult: new Set(required),
				onlyAnalyze: options.onlyAnalyze,
			},
			context,
			this.#sets,
			this.#rewrite,
		);
		if (!options.onlyAnalyze) this.#checkFeatures(isPreparedInput ? undefined : table);
		if (resolved.pushedDown.changed && (!options.onlyAnalyze || options.modifyInPlace) && this.#subquery) await this.#describeSubquery();

		let rowFilter: FilterAnalysis | undefined;
		let additionalFilter: FilterAnalysis | undefined;
		if (table) {
			for (const [kind, condition] of [["policy", this.#rowPolicy] as const, ["additional", this.#extraCondition] as const]) {
				if (!condition) continue;
				const filter = await resolveFilter(condition, table, context, this.#rewrite);
				if (kind === "policy") rowFilter = filter;
				else additionalFilter = filter;
				for (const name of filter.actions.requiredNames) if (!names.includes(name)) names.push(name);
			}
		}
		const source = table ? columnsOf(table, names) : resolved.columns;

		const neededAfterPrewhere: string[] = [];
		if (table && left?.sample) neededAfterPrewhere.push(...(table.queryMetadata.samplingKey?.actions.requiredNames ?? []));
		if (table && left?.final) neededAfterPrewhere.push(...(table.queryMetadata.sortingKey?.actions.requiredNames ?? []));
		if (additionalFilter) neededAfterPrewhere.push(...additionalFilter.actions.requiredNames);

		const right = this.#tables.right;
		const joinPlan = this.#join && right && (await JoinPlan.create(this.#join, right, context, this.#rewrite, options, this.#streaming));
		const analysis = analyzer.analyze({
			neededAfterPrewhere,
			...(joinPlan && { convertLeft: (header: Header) => joinPlan.convert(header) }),
		});
		const header = analysis.projection.outputs.map(({ name, type }) => ({ name, type }));
		return { resolved, viewQuery, analyzer, analysis, joinPlan, source, rowFilter, additionalFilter, header };
	}

	#checkFeatures(table: Table | undefined): void {
		const left = this.#tables.left;
		if (left?.sample && !table?.features.sampling) {
			throw new DbError("SAMPLING_NOT_SUPPORTED", "Illegal SAMPLE: stream doesn't support sampling");
		}
		if (left?.final && !table?.features.final) {
			throw new DbError("ILLEGAL_FINAL", table ? `Storage ${table.engine} doesn't support FINAL` : "Illegal FINAL");
		}
		if (this.#select.prewhere && !table?.features.prewhere) {
			throw new DbError("ILLEGAL_PREWHERE", table ? `Storage ${table.engine} doesn't support PREWHERE` : "Illegal PREWHERE");
		}
	}
}

/** Reads `{'table': 'condition', …}`, the form of settings that are maps. */
function parseTextMap(text: string): [string, string][] {
	const node = parseExpression(text);
	const list = node.kind === "function" ? node.args : [];
	const pairs: [string, string][] = [];
	const textOf = (item: Expression | undefined): string =>
		item?.kind === "literal" && item.value.type === "string" ? item.value.value : "";
	for (let i = 0; i + 1 < list.length; i += 2) pairs.push([textOf(list[i]), textOf(list[i + 1])]);
	return pairs;
}
