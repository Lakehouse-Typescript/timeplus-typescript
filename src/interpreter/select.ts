import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { mapOf } from "../common/setting-values.ts";
import { untilReady } from "../functions/not-ready.ts";
import type { Expression, SelectQuery, SelectUnion, TableExpression } from "../parser/ast.ts";
import { cloneNode, formatNode, parseSettingExpression } from "../parser/index.ts";
import type { PlanStep } from "../processors/plan.ts";
import type { StreamFacts, Table } from "../storage/table.ts";
import { sessionEnd, sessionStart, windowEnd, windowStart } from "../streaming/names.ts";
import type { StreamingWindow } from "../streaming/windows.ts";
import type { TypeId } from "../types/index.ts";
import { type Analysis, type FilterAnalysis, QueryAnalyzer, type StreamingAnalysis } from "./analyzer.ts";
import type { QueryContext } from "./context.ts";
import { customKeyFilter } from "./custom-key.ts";
import { checkDeterministic } from "./deterministic.ts";
import { JoinPlan } from "./join-plan.ts";
import { JoinedTables } from "./joined-tables.ts";
import { describeQuery, interpretQuery, type QueryInterpreter, type SelectOptions } from "./query.ts";
import { type ResolvedQuery, resolveSelect } from "./resolve.ts";
import {
	addEventTimeCondition,
	analyzeShape,
	applyEmitLast,
	applyWithAlias,
	applyWithSubquery,
	checkEmit,
	checkEmitVersion,
	collectSeekPoints,
	emitsChangelog,
	isFixedPoint,
	isKeyedStorage,
	joinKindAndStrictness,
	moveToPrewhere,
	parseSeekTo,
	type QuerySemantics,
	type RewriteContext,
	repeatPrewhere,
	rewriteJoins,
	type SeekPoint,
	semanticOf,
	semanticsOfQuery,
	substituteStreamingFunctions,
	trackChanges,
	unnestSubqueries,
} from "./rewrite/index.ts";
import { deltaColumn } from "./rewrite/walk.ts";
import { QueryRewriteContext } from "./rewrite-context.ts";
import { planSelect } from "./select-plan.ts";
import { PreparedSets } from "./set.ts";
import { applySettings } from "./setting-changes.ts";
import { prepareSets, subqueryContext } from "./subquery.ts";
import type { TableJoin } from "./table-join.ts";
import { columnsOf, planReading, type ReadingPlan, resolveFilter } from "./table-reading.ts";

export interface SelectInput {
	/** Columns of the result that are wanted; all if it is empty. */
	readonly required?: readonly string[];
	/** Rows to work on in place of the first table. */
	readonly rows?: PlanStep | undefined;
	/** The table to read, whatever `FROM` says. A mutation gives it, which gets all rows: those that a policy hides have to stay. */
	readonly table?: Table | undefined;
}

/** Types without values, which a result can have only if the column is constant. */
const valuelessTypes: ReadonlySet<TypeId> = new Set(["nothing", "function", "set"]);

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
	/** Set if the query never ends. */
	readonly streaming: StreamingSelect | undefined;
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
	/** The share of one of several servers with the same rows. */
	readonly replicaFilter: FilterAnalysis | undefined;
	readonly header: Header;
}

/** If the storage of a context has a list under this name, all queries of a statement but those of views are added to it after their analysis. */
export const analyzedKey = "analyzed queries";

/** Only over streams there is something to say about when results are given. */
function noOwnEmit({ aggregates }: QueryAnalyzer): undefined {
	if (!aggregates.some((aggregate) => aggregate.function.ownEmit)) return undefined;
	const message = "User Defined Aggregate function with own emit strategy cannot be used in non-streaming query";
	throw new DbError("UDA_NOT_APPLICABLE", message);
}

/** What is known of a query that reads a stream. */
export interface StreamingSelect {
	readonly semantics: QuerySemantics;
	/** The first table has to give its rows as a changelog. */
	readonly tracksChanges: boolean;
	/** From where the first table is read. */
	readonly seekTo: readonly SeekPoint[];
	/** Old rows must come in the order of their event time. */
	readonly inOrder: boolean;
	readonly window: StreamingWindow | undefined;
	readonly emitVersion: boolean;
	/** The rows come from an aggregation without windows, which gives them in batches of its own. */
	readonly readsAggregation: boolean;
	/** An aggregate function says itself when it has results. */
	readonly ownEmit: boolean;
	/** The query comes to the same result when it starts again without a saved state. */
	readonly isConsistent: boolean;
}

const plainFacts: StreamFacts = { ...semanticOf("append", false), aggregates: false };

/** Columns with the time at which rows came in. Only the log has them. */
const arrivalColumns = ["_tp_append_time", "_tp_ingest_time", "_tp_process_time"];

/** One `SELECT` without unions. */
export class SelectInterpreter implements QueryInterpreter {
	readonly prepared: PreparedSelect;
	readonly ignoresLimits: boolean;
	readonly ignoresQuota: boolean;
	readonly facts: StreamFacts;

	private constructor(prepared: PreparedSelect, ignoresLimits: boolean) {
		this.prepared = prepared;
		this.ignoresLimits = ignoresLimits || prepared.options.ignoreLimits;
		this.ignoresQuota = ignoresLimits || prepared.options.ignoreQuota;
		const { streaming } = prepared;
		this.facts = streaming ? { ...streaming.semantics.output, aggregates: this.hasAggregation && !streaming.window } : plainFacts;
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

	get isConsistentWithoutCheckpoint(): boolean {
		return this.prepared.streaming?.isConsistent ?? true;
	}

	ignoreTotals(): void {
		delete this.prepared.select.withTotals;
	}

	plan(): Promise<PlanStep> {
		return untilReady(() => planSelect(this.prepared));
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
	#subqueryIsConsistent = true;
	/** What the first table or the subquery in its place gives. */
	#facts: StreamFacts = plainFacts;
	#semantics: QuerySemantics;
	#tracksChanges = false;
	#readsAggregation = false;
	#seekTo: readonly SeekPoint[] = [];
	#rightSeekTo: SeekPoint | undefined;
	#window: StreamingWindow | undefined;
	#emitVersion = false;
	/** Columns of the result that somebody wants; empty for all. */
	#required: readonly string[];
	#join: TableJoin | undefined;
	#sets = new PreparedSets();
	#rowPolicy: Expression | undefined;
	#extraCondition: Expression | undefined;
	#replicaCondition: Expression | undefined;
	ignoresLimits = false;
	prepared: PreparedSelect | undefined;

	constructor(select: SelectQuery, context: QueryContext, options: SelectOptions, input: SelectInput) {
		this.#select = select;
		this.#context = context;
		this.#options = options;
		this.#input = input;
		this.#required = input.required ?? [];
		this.#semantics = semanticsOfQuery(plainFacts, { hasAggregates: false, emitsChangelog: false });
		this.#rewrite = new QueryRewriteContext(context);
		this.#prepareTree();
		this.#tables = new JoinedTables(select, subqueryContext(context), options);
	}

	get #settings() {
		return this.#context.settings;
	}

	get #streaming(): boolean {
		return this.#facts.streaming;
	}

	/** All that is done before the tables are known. */
	#prepareTree(): void {
		const select = this.#select;
		// Only checks the setting for joins that do not say it.
		joinKindAndStrictness(select, this.#rewrite);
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
		if (!select.emit) return;
		checkEmit(select);
		applyEmitLast(select, this.#rewrite);
		if (select.emit?.session) this.#settings.set("default_hash_table", "hybrid");
		applySettings(select.settings, this.#context);
	}

	async run(): Promise<void> {
		const { rows } = this.#input;
		await this.#resolveTables();
		if (this.#streaming && !rows) await this.#trackChanges();
		this.#seek();
		this.#join = this.#tables.makeJoin(this.#select);
		if (!this.#input.table) {
			if (this.#table) this.#checkTable(this.#table);
			if (this.#tables.tables.length > 1) this.#settings.set("parallel_replicas_custom_key", "");
			else this.#replicaCondition = await customKeyFilter(this.#table, this.#context, this.#rewrite);
		}
		this.#prepareStreamingFunctions();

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
		const names = analysis.source.map(({ name }) => name);
		const streaming = this.#streaming ? await this.#finishStreaming(analysis, names) : undefined;
		if (!streaming && emitsChangelog(this.#select) && !this.#settings.bool("remote_fetch_concat")) {
			throw new DbError("NOT_IMPLEMENTED", "Emit changelog is only supported in streaming processing query");
		}
		if (this.#window && !names.includes(windowStart) && !names.includes(windowEnd)) {
			throw new DbError(
				"WINDOW_COLUMN_NOT_REFERENCED",
				"Neither window_start nor window_end is referenced in the query, but streaming window function is used",
			);
		}
		const { rowFilter, ...rest } = analysis;
		const reading = table
			? await planReading(
					table,
					analysis.source,
					analysis.resolved,
					analysis.analysis,
					rowFilter,
					{ movesToPrewhere, streaming: streaming !== undefined },
					this.#context,
					this.#rewrite,
				)
			: { columns: analysis.source, prewhere: undefined, rowFilter: undefined, hasRowPolicy: false, aliases: undefined };
		this.prepared = {
			select: this.#select,
			context: this.#context,
			rewriteContext: this.#rewrite,
			options: this.#options,
			table,
			subquery: this.#subquery,
			rows,
			streaming,
			sets: this.#sets,
			reading,
			...rest,
		};
		if (!this.#options.isOfView) (this.#context.storage.get(analyzedKey) as PreparedSelect[] | undefined)?.push(this.prepared);
	}

	/** Finds the tables and their columns, and makes subqueries of all but the last two if there are more. */
	async #resolveTables(): Promise<void> {
		const { rows, table } = this.#input;
		const tables = this.#tables;
		const select = this.#select;
		if (!rows) this.#table = table ?? (await tables.leftTable());
		if (rows || !(await tables.resolve())) tables.useColumns(this.#table, rows?.header ?? []);
		if (!rows && tables.tables.length > 1) {
			const options = { changelog: emitsChangelog(select), isSubquery: this.#options.isSubquery };
			rewriteJoins(select, tables.tables, options, this.#rewrite);
			tables.reset(select);
			await tables.resolve();
			if (this.#table && tables.leftSubquery) this.#table = undefined;
		}
		if (rows) {
			this.#subqueryHeader = rows.header;
			this.#facts = { ...plainFacts, streaming: rows.streaming };
		} else if (this.#table) {
			this.#facts = await this.#table.facts(this.#context);
			this.#context.isDistributed = this.#table.features.remote ?? false;
		} else await this.#describeSubquery();
		this.#semantics = this.#findSemantics();
	}

	async #describeSubquery(): Promise<void> {
		const subquery = this.#tables.leftSubquery;
		this.#subquery = subquery;
		if (!subquery) return;
		const context = subqueryContext(this.#context);
		const { parameterizedView } = this.#options;
		const options = { isSubquery: true, depth: this.#options.depth + 1, parameterizedView };
		// `EXPLAIN SYNTAX` shows what becomes of the subquery too.
		const { header, facts, isConsistentWithoutCheckpoint } = this.#options.modifyInPlace
			? await interpretQuery(subquery, context, { ...options, onlyAnalyze: true, modifyInPlace: true })
			: await describeQuery(subquery, formatNode(subquery), context, options);
		this.#subqueryHeader = header;
		this.#subqueryIsConsistent = isConsistentWithoutCheckpoint;
		this.#facts = facts;
	}

	#findSemantics(): QuerySemantics {
		const select = this.#select;
		const right = this.#tables.tables[1]?.facts;
		const join = right && joinKindAndStrictness(select, this.#rewrite);
		const { aggregates } = this.#streaming ? analyzeShape(select, this.#rewrite) : { aggregates: false };
		this.#readsAggregation = this.#facts.aggregates && !right;
		return semanticsOfQuery(this.#facts, {
			join: join && { right, ...join },
			hasAggregates: aggregates,
			emitsChangelog: emitsChangelog(select),
			readsAggregation: this.#readsAggregation && aggregates && !this.#table?.windowKind,
			appendOnly: this.#settings.bool("enforce_append_only"),
		});
	}

	/** Has the tables and subqueries give changelogs where the query needs them, and adds `_tp_delta` to a result that is one. */
	async #trackChanges(): Promise<void> {
		const { trackLeft, trackRight, output } = this.#semantics;
		if (!trackLeft && !trackRight && !output.changelog) return;
		this.#tracksChanges = trackLeft;
		const options = {
			trackLeft,
			trackRight,
			changelogOutput: output.changelog,
			changelogInput: this.#facts.changelog,
			isSubquery: this.#options.isSubquery,
		};
		const { inputRewritten, deltaRequired } = trackChanges(this.#select, options);
		if (inputRewritten) {
			this.#table = undefined;
			this.#subquery = undefined;
			this.#tables.reset(this.#select);
			await this.#resolveTables();
			this.#tracksChanges ||= this.#semantics.trackLeft;
		}
		if (deltaRequired && this.#required.length > 0 && !this.#required.includes(deltaColumn)) {
			this.#required = [...this.#required, deltaColumn];
		}
	}

	/** Looks at the setting `seek_to`. */
	#seek(): void {
		const text = this.#settings.string("seek_to");
		const points = parseSeekTo(text, Date.now());
		if (!this.#streaming) return;
		this.#seekTo = points;
		if (points[0]?.by !== "time") return;
		if (points.length > 1) {
			throw new DbError("NOT_IMPLEMENTED", "It doesn't support time based `seek_to` settings for multiple shards");
		}
		if (this.#table && !this.#table.features.accurateSeek) addEventTimeCondition(this.#select, points[0].point);
	}

	/** Without the setting, conditions on the event time and the sequence number tell where to start. */
	#seekByConditions(): void {
		if (!this.#streaming || this.#settings.string("seek_to") !== "") return;
		const [left, right] = collectSeekPoints(this.#select, this.#tables.tables, this.#rewrite);
		// The analysis may run again, and conditions can be gone by then.
		if (left && this.#seekTo[0]?.text === "") this.#seekTo = [left];
		this.#rightSeekTo ??= right;
	}

	#prepareStreamingFunctions(): void {
		const changelog = this.#semantics.input.changelog;
		const kind = this.#table?.windowKind;
		const title = kind && ({ tumble: "Tumble", hop: "Hop", session: "Session" } as const)[kind];
		const options = { streaming: this.#streaming, changelog, window: title };
		this.#emitVersion = substituteStreamingFunctions(this.#select, options, this.#rewrite).emitVersion;
		this.#window = this.#table?.makeWindow();
		if (this.#window && changelog) {
			throw new DbError("NOT_IMPLEMENTED", `The window '${title}' is not supported in changelog query processing`);
		}
	}

	/** The last checks of a query over a stream, and settings that follow from it. */
	async #finishStreaming(
		{ analyzer, analysis, joinPlan }: Pick<PreparedSelect, "analyzer" | "analysis" | "joinPlan">,
		names: readonly string[],
	): Promise<StreamingSelect> {
		const settings = this.#settings;
		if (analyzer.hasWindows) throw new DbError("NOT_IMPLEMENTED", "Window functions are not supported in streaming queries");
		if (joinPlan?.joinsStreams && this.#subquery && this.#facts.changelog) {
			const options = { isSubquery: true, depth: this.#options.depth + 1, onlyAnalyze: true };
			const subquery = await interpretQuery(this.#subquery, subqueryContext(this.#context), options);
			checkDeterministic(subquery, names, "The joined left subquery with changelog data stream");
		}
		const seekTo = this.#seekTo;
		if (settings.bool("enable_backfill_from_historical_store")) {
			const seeksBySequence = seekTo[0]?.by === "sequence" && !["", "earliest"].includes(seekTo[0].text);
			const isReplay = settings.number("replay_speed") > 0;
			if (seeksBySequence || isReplay || arrivalColumns.some((name) => names.includes(name))) {
				settings.set("enable_backfill_from_historical_store", "0");
			}
		}
		const { hasAggregation } = analyzer;
		const isWindowed = settings.bool("emit_during_backfill") && hasAggregation && this.#window !== undefined;
		if (isWindowed || (!hasAggregation && hasStatefulFunctions(analysis))) settings.set("force_backfill_in_order", "1");
		return {
			semantics: this.#semantics,
			tracksChanges: this.#tracksChanges,
			seekTo,
			inOrder: settings.bool("force_backfill_in_order"),
			window: this.#window,
			emitVersion: this.#emitVersion,
			readsAggregation: this.#readsAggregation,
			ownEmit: analyzer.aggregates.some((aggregate) => aggregate.function.ownEmit),
			isConsistent: await this.#isConsistent(joinPlan),
		};
	}

	/** Whether all rows that the query has seen can be read again in the same way. */
	async #isConsistent(joinPlan: JoinPlan | undefined): Promise<boolean> {
		if (!this.#settings.bool("enable_backfill_from_historical_store") || !this.#subqueryIsConsistent) return false;
		if (joinPlan?.joinsStreams || (!this.#options.isSubquery && this.#semantics.output.changelog)) return false;
		const origin = this.#table?.origin;
		if (!origin) return true;
		if ("queries" in origin) {
			const options = { isSubquery: true, depth: this.#options.depth + 1 };
			return (await describeQuery(origin, formatNode(origin), subqueryContext(this.#context), options)).isConsistentWithoutCheckpoint;
		}
		if (isKeyedStorage(origin.semantic)) return true;
		const { ttl, columnTtl } = origin.metadata;
		return !ttl && !columnTtl?.size && this.#seekTo.every(isFixedPoint);
	}

	#checkTable({ id }: Table): void {
		if (id.database === "system" && !this.#settings.bool("_tp_internal_system_open_sesame")) {
			throw new DbError("DATABASE_ACCESS_DENIED", "Have no permission to access system database");
		}
		this.#rowPolicy = this.#context.engine.access?.rowFilter(id, this.#context);
		const filters = this.#settings.string("additional_table_filters");
		const target = this.#tables.tables[0]?.table;
		if (filters === "" || !target) return;
		for (const [name, condition] of mapOf(filters)) {
			const isMeant =
				name === target.alias ||
				(name === target.table && this.#context.currentDatabase === target.database) ||
				name === `${target.database}.${target.table}`;
			if (isMeant) {
				this.#extraCondition = parseSettingExpression(condition, "additional filter", this.#settings);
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

	async #analyze(movesToPrewhere: boolean) {
		const select = this.#select;
		const context = this.#context;
		const options = this.#options;
		const table = this.#table;
		const required = this.#required;
		const streaming = this.#streaming;
		const { input, output } = this.#semantics;
		const isPreparedInput = this.#input.rows !== undefined;

		const inline = table?.inlineQuery;
		const isCalled = inline !== undefined && this.#tables.left?.func !== undefined;
		const hideView = inline && showView(select, inline);
		const resolved = await resolveSelect(
			select,
			{ columns: this.#subqueryHeader.map(({ name, type }) => ({ name, type })), table, isCalled },
			this.#tables.tables,
			this.#join,
			{ ...options, required, streaming, changelogInput: input.changelog, changelogOutput: output.changelog },
			context,
			this.#rewrite,
		);
		const viewQuery = hideView?.() ?? resolved.pushedDown.proxyQuery;
		if (this.#emitVersion) checkEmitVersion({ streaming, aggregates: resolved.aggregates.length > 0 || select.groupBy !== undefined });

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
		this.#seekByConditions();

		if (!options.onlyAnalyze) await prepareSets(select, this.#sets, context, options.depth);
		const analyzer = new QueryAnalyzer(
			{
				select,
				sourceColumns: resolved.columns,
				sourceHeader: this.#subqueryHeader,
				arrayJoin: resolved.arrayJoin.resultToSource,
				join: this.#join,
				aggregates: resolved.aggregates,
				windowFunctions: resolved.windowFunctions,
				afterWindow: resolved.afterWindow,
				changelogInput: input.changelog,
				requiredResult: new Set(required),
				onlyAnalyze: options.onlyAnalyze,
				parameterizedView: options.parameterizedView,
			},
			context,
			this.#sets,
			this.#rewrite,
		);
		if (!options.onlyAnalyze) this.#checkFeatures(isPreparedInput ? undefined : table);
		if (resolved.pushedDown.changed && (!options.onlyAnalyze || options.modifyInPlace) && this.#subquery) await this.#describeSubquery();

		let rowFilter: FilterAnalysis | undefined;
		let additionalFilter: FilterAnalysis | undefined;
		let replicaFilter: FilterAnalysis | undefined;
		if (table) {
			const filter = async (condition: Expression | undefined): Promise<FilterAnalysis | undefined> => {
				const resolved = condition && (await resolveFilter(condition, table, context, this.#rewrite, names));
				for (const name of resolved?.actions.requiredNames ?? []) if (!names.includes(name)) names.push(name);
				return resolved;
			};
			rowFilter = await filter(this.#rowPolicy);
			additionalFilter = await filter(this.#extraCondition);
			replicaFilter = await filter(this.#replicaCondition);
		}
		const source = table ? columnsOf(table, names) : resolved.columns;

		const neededAfterPrewhere: string[] = [];
		if (table && left?.sample) neededAfterPrewhere.push(...(table.queryMetadata.samplingKey?.actions.requiredNames ?? []));
		if (table && left?.final) neededAfterPrewhere.push(...(table.queryMetadata.sortingKey?.actions.requiredNames ?? []));
		for (const filter of [additionalFilter, replicaFilter]) neededAfterPrewhere.push(...(filter?.actions.requiredNames ?? []));
		if (rowFilter && streaming) neededAfterPrewhere.push(...rowFilter.actions.requiredNames);

		const right = this.#tables.right;
		if (this.#join && table?.features.remote) {
			const isAlwaysGlobal = this.#settings.bool("prefer_global_in_and_join");
			this.#join.isGlobal = isAlwaysGlobal || select.from!.some((one) => one.kind === "table" && one.join?.locality === "global");
		}
		const joinPlan =
			this.#join && right && (await JoinPlan.create(this.#join, right, context, this.#rewrite, options, streaming, this.#rightSeekTo));
		const analysis = analyzer.analyze({
			neededAfterPrewhere,
			...(joinPlan && { convertLeft: (header: Header) => joinPlan.convert(header) }),
			streaming: streaming ? this.#streamingAnalysis(analyzer) : noOwnEmit(analyzer),
		});
		const header = analysis.projection.outputs.map(({ name, type, constant }): NameAndType => {
			if (!constant && valuelessTypes.has(type.id)) {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Cannot create column of type ${type.name}`);
			}
			return constant && constant.kind !== "set" ? { name, type, constant } : { name, type };
		});
		return { resolved, viewQuery, analyzer, analysis, joinPlan, source, rowFilter, additionalFilter, replicaFilter, header };
	}

	/** What the analysis has to know about a query over a stream. */
	#streamingAnalysis({ hasAggregation, aggregates }: QueryAnalyzer): StreamingAnalysis {
		const window = this.#window;
		const ownEmit = aggregates.some((aggregate) => aggregate.function.ownEmit);
		return {
			partitionFirst: hasAggregation && window !== undefined && !ownEmit,
			emitVersion: this.#emitVersion,
			changelogOutput: this.#semantics.output.changelog,
			sessionColumns: window?.kind === "session" ? [window.timeColumn, sessionStart, sessionEnd] : [],
		};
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

/** Puts the query of a view in place of its name. Gives a function that puts the name back, and returns the query as it is then. */
export function showView(select: SelectQuery, view: SelectUnion): () => SelectUnion {
	const element = select.from?.find((candidate) => candidate.kind === "table");
	if (!element) return () => view;
	const named = element.table;
	const { name: called } = named.func ?? {};
	const name = called === "view" ? "__view" : called || named.alias || named.table!.parts.at(-1)!;
	const { table: _table, func: _func, ...others } = named;
	const shown: TableExpression = { ...others, alias: name, subquery: { kind: "subquery", query: cloneNode(view) } };
	element.table = shown;
	return () => {
		element.table = named;
		return shown.subquery!.query;
	};
}

/** Some function of the query, such as `lag`, needs the rows in their order. */
function hasStatefulFunctions(analysis: Analysis): boolean {
	const { beforeArrayJoin, beforeJoin, where, partitionBy, shuffleBy, beforeOrderBy, beforeLimitBy, projection } = analysis;
	const steps = [beforeArrayJoin, beforeJoin, where?.actions, partitionBy?.actions, shuffleBy?.actions, beforeOrderBy, beforeLimitBy];
	return [...steps, projection].some((actions) => actions?.hasStateful);
}
