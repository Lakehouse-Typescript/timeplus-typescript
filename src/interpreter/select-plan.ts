import { wrapState } from "../aggregates/aggregate-function.ts";
import { CountFunction, type CountState } from "../aggregates/sums.ts";
import type { Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import { columnName } from "../parser/index.ts";
import { stateType } from "../processors/aggregation-params.ts";
import { Chunk } from "../processors/chunk.ts";
import type { AggregateDescription, SortDescription, WindowDescription } from "../processors/descriptions.ts";
import { sizeLimits } from "../processors/limits.ts";
import type { PlanStep } from "../processors/plan.ts";
import {
	AggregatingStep,
	ArrayJoinStep,
	aggregationParams,
	CubeStep,
	DelayedCreatingSetsStep,
	DistinctStep,
	ExpressionStep,
	ExtremesStep,
	FillingStep,
	FilterStep,
	GROUPING_SET_COLUMN,
	LimitByStep,
	LimitStep,
	MergingAggregatedStep,
	OffsetStep,
	ReadFromPreparedSourceStep,
	ReadNothingStep,
	RollupStep,
	SortingStep,
	sortingSettings,
	TotalsHavingStep,
	totalsModeFrom,
	WindowStep,
} from "../processors/steps/index.ts";
import { StreamingAggregatingStep } from "../streaming/aggregation.ts";
import { type EmitParams, makeEmitParams } from "../streaming/emit-params.ts";
import { StreamingLimitStep, StreamingOffsetStep, StreamingSortingStep } from "../streaming/order.ts";
import { ReplayStep, replayOptions } from "../streaming/replay.ts";
import { LightShufflingStep, SubstreamShufflingStep } from "../streaming/shuffling.ts";
import { WatermarkStep } from "../streaming/watermark.ts";
import { types } from "../types/index.ts";
import { ActionsDag } from "./actions.ts";
import type { Analysis, FilterAnalysis, QueryAnalyzer } from "./analyzer.ts";
import { castFunction } from "./cast.ts";
import type { QueryContext } from "./context.ts";
import {
	describeInterpolate,
	hasTotalsInFrom,
	type Limits,
	limitByOf,
	limitForSorting,
	limitsOf,
	rowsWithin,
	sortDescriptionOf,
	sortDescriptionOfKeys,
} from "./order-by.ts";
import { interpretQuery, isAfter, type Stage, subqueryOptions } from "./query.ts";
import { sequenceColumn } from "./rewrite/walk.ts";
import type { PreparedSelect } from "./select.ts";
import { streamingAggregationParams } from "./streaming-aggregation.ts";
import { subqueryContext, withTypesOf } from "./subquery.ts";

/** Makes the steps of a query after its analysis. */
export async function planSelect(prepared: PreparedSelect): Promise<PlanStep> {
	const planner = new SelectPlanner(prepared);
	const step = await planner.plan();
	const { header, context } = prepared;
	const isSame =
		step.header.length === header.length &&
		header.every(({ name, type, constant }, i) => {
			const column = step.header[i]!;
			return column.name === name && column.type.equals(type) && !column.constant === !constant;
		});
	if (isSame || prepared.options.stage !== "complete") return step;
	const converting = ActionsDag.converting(context, step.header, header, "name", castFunction(), types.string, { ignoreConstants: true });
	return new ExpressionStep(step, converting);
}

function compareWindows(a: WindowDescription, b: WindowDescription): number {
	const [left, right] = [a.fullSort, b.fullSort];
	for (let i = 0; i < Math.min(left.length, right.length); i++) {
		const [x, y] = [left[i]!, right[i]!];
		if (x.name !== y.name) return x.name < y.name ? -1 : 1;
		if (x.direction !== y.direction) return x.direction - y.direction;
		if (x.nullsDirection !== y.nullsDirection) return x.nullsDirection - y.nullsDirection;
	}
	return right.length - left.length;
}

const isPrefix = (prefix: SortDescription, full: SortDescription): boolean =>
	prefix.every(({ name, direction, nullsDirection }, i) => {
		const other = full[i];
		return other?.name === name && other.direction === direction && other.nullsDirection === nullsDirection;
	});

class SelectPlanner {
	readonly #query: PreparedSelect;
	readonly #context: QueryContext;
	readonly #settings: Settings;
	readonly #analysis: Analysis;
	readonly #analyzer: QueryAnalyzer;
	readonly #limits: Limits;
	readonly #order: SortDescription;
	/** Where the query is computed up to. */
	readonly #to: Stage;
	/** How far the source of the rows has come with it. */
	#from: Stage;
	#step!: PlanStep;
	#emitParams: EmitParams | undefined;

	constructor(query: PreparedSelect) {
		this.#query = query;
		this.#context = query.context;
		this.#settings = query.context.settings;
		this.#analysis = query.analysis;
		this.#analyzer = query.analyzer;
		this.#limits = limitsOf(query.select, query.context);
		this.#order = sortDescriptionOf(query.select, query.context);
		this.#to = query.options.stage;
		// Queries that do not end are computed here.
		const isShared = !query.options.onlyAnalyze && !query.streaming;
		this.#from = (isShared && query.table?.stage(this.#to, query.select, query.context)) || "fetch_columns";
	}

	async plan(): Promise<PlanStep> {
		const { select, options, sets } = this.#query;
		const hasSubtotals = select.withRollup || select.withCube;
		const unsupported = (message: string): never => {
			throw new DbError("NOT_IMPLEMENTED", message);
		};
		if (select.groupingSets && select.withTotals) unsupported("WITH TOTALS and GROUPING SETS are not supported together");
		if (select.groupingSets && hasSubtotals) unsupported("GROUPING SETS are not supported together with ROLLUP and CUBE");
		if (this.#analysis.having && select.withTotals && hasSubtotals) {
			unsupported("WITH TOTALS and WITH ROLLUP or CUBE are not supported together in presence of HAVING");
		}
		if (options.onlyAnalyze) this.#readNothing();
		else await this.#read();
		if (this.#to !== "fetch_columns") {
			const isIntermediate = this.#from === "with_mergeable_state" && this.#to === "with_mergeable_state";
			const isFirst = this.#from === "fetch_columns";
			if (isIntermediate) {
				this.#sortAhead();
				if (this.#analyzer.hasAggregation) this.#mergeAggregated();
			}
			if (isFirst) this.#addFirstStage();
			if (isAfter(this.#to, "with_mergeable_state") && this.#from !== "complete") await this.#addSecondStage(isFirst);
			this.#keepWanted();
		}
		const subqueries = sets.subqueries;
		return subqueries.length > 0 ? new DelayedCreatingSetsStep(this.#step, subqueries) : this.#step;
	}

	#compute(actions: ActionsDag | undefined, description: string): void {
		if (actions) this.#step = new ExpressionStep(this.#step, actions, description);
	}

	#filter(filter: FilterAnalysis | undefined, description: string): void {
		if (filter) this.#step = new FilterStep(this.#step, filter.actions, filter.column, filter.remove, description);
	}

	#readNothing(): void {
		const { source, streaming, reading } = this.#query;
		this.#step = new ReadNothingStep(source, streaming !== undefined);
		this.#filter(reading.rowFilter, "Row-level security filter");
		const { prewhere } = reading;
		if (!prewhere) return;
		const { rowFilter } = prewhere;
		if (rowFilter) this.#filter({ ...rowFilter, remove: true }, "Row-level security filter (PREWHERE)");
		this.#filter({ ...prewhere, remove: prewhere.removeColumn }, "PREWHERE");
	}

	/** The one aggregate of a query that only counts rows. */
	get #count(): AggregateDescription | undefined {
		const { resolved, streaming, table, reading, additionalFilter, replicaFilter } = this.#query;
		const [aggregate, ...others] = this.#analyzer.aggregates;
		if (!resolved.onlyCounts || streaming || !table || reading.hasRowPolicy || additionalFilter || replicaFilter) return undefined;
		// The number of rows of the parts can contain deleted ones.
		if (table.features.trivialCount === false) return undefined;
		if (this.#to === "fetch_columns" || this.#from !== "fetch_columns") return undefined;
		return others.length === 0 && aggregate?.function instanceof CountFunction ? aggregate : undefined;
	}

	/** Takes `count()` over a whole table from the table itself. */
	async #countAtOnce(): Promise<PlanStep | undefined> {
		const { table, select, sets } = this.#query;
		const aggregate = this.#count;
		if (!aggregate || !table) return undefined;
		const hasCondition = select.prewhere || select.where;
		const rows = hasCondition ? await table.totalRowsByPartition(select, sets, this.#context) : await table.countRows(this.#settings);
		if (rows === undefined) return undefined;
		const type = stateType(aggregate);
		const state: CountState = { count: rows };
		const header = [{ name: aggregate.name, type }];
		return new ReadFromPreparedSourceStep(header, [new Chunk([type.columnOf([wrapState(state)])], 1)], {
			description: "Optimized trivial count",
		});
	}

	async #read(): Promise<void> {
		const { select, context, options, rows, subquery, table, reading, source, additionalFilter, replicaFilter, streaming } = this.#query;
		const settings = this.#settings;
		const count = await this.#countAtOnce();
		if (count) {
			this.#step = count;
			this.#from = "with_mergeable_state";
			return;
		}
		const mostColumns = settings.number("max_columns_to_read");
		if (mostColumns > 0 && reading.columns.length > mostColumns) {
			throw new DbError(
				"TOO_MANY_COLUMNS",
				`Limit for number of columns to read exceeded. Requested: ${reading.columns.length}, maximum: ${mostColumns}`,
			);
		}

		// Without anything that needs more rows, it is enough to read as many as `LIMIT` lets through.
		let maxBlockSize = settings.number("max_block_size");
		let singleStream = false;
		let limit = 0;
		const hasArrayJoin = select.from?.some(({ kind }) => kind === "array_join");
		const isFilteredBefore = reading.rowFilter || additionalFilter || replicaFilter;
		const isFiltered = select.prewhere || select.where || reading.prewhere || isFilteredBefore;
		const isGrouped = select.groupBy || select.having || this.#analyzer.hasAggregation || this.#analyzer.hasWindows;
		const isPlain = !isGrouped && !select.distinct && !select.limitWithTies && !select.limitBy && !this.#query.joinPlan;
		const wanted = isPlain && this.#limits.limit > 0 ? rowsWithin(this.#limits) : undefined;
		// A table that applies the condition and the order itself needs no more rows than these.
		const enough = wanted !== undefined && !hasArrayJoin && !isFilteredBefore ? wanted : 0;
		if (wanted !== undefined && !select.orderBy && !isFiltered) {
			if (wanted < maxBlockSize) {
				maxBlockSize = Math.max(1, wanted);
				singleStream = true;
			}
			if (!hasArrayJoin) limit = wanted;
		}
		if (maxBlockSize === 0) throw new DbError("PARAMETER_OUT_OF_BOUND", "Setting 'max_block_size' cannot be zero");
		const isInOrder = settings.bool("optimize_aggregation_in_order") && !settings.bool("query_plan_aggregation_in_order");
		if (isInOrder && select.groupingSets && !subquery) {
			// To read in the order of the keys Proton asks for their names, and a list of keys has none.
			throw new DbError("LOGICAL_ERROR", "Trying to get name of not a column: ExpressionList");
		}

		if (rows) this.#step = rows;
		else if (subquery) {
			const names = source.map(({ name }) => name);
			const inner = await interpretQuery(subquery, subqueryContext(context), subqueryOptions({ ...options, modifyInPlace: false }), names);
			if (this.#analyzer.hasAggregation) inner.ignoreTotals();
			this.#step = withTypesOf(await inner.plan(), source, context);
		} else if (table) {
			const left = select.from?.find((element) => element.kind === "table")?.table;
			const { sample, sampleOffset } = left ?? {};
			const ratio = (part: NonNullable<typeof sample>): number => Number(part.numerator) / Number(part.denominator);
			const names = reading.columns.map(({ name }) => name);
			context.root.record?.read(table.id, names);
			const replay = settings.number("replay_speed") > 0 ? replayOptions(table, settings) : undefined;
			this.#step = await table.read({
				columns: replay ? [...new Set([...names, replay.timeColumn, sequenceColumn])] : names,
				context,
				query: select,
				viewQuery: this.#query.viewQuery,
				sets: this.#query.sets,
				final: left?.final ?? false,
				sample: sample && { size: ratio(sample), offset: sampleOffset ? ratio(sampleOffset) : 0 },
				prewhere: reading.prewhere,
				additionalFilter,
				limit,
				limitAfterFilter: select.orderBy ? 0 : enough,
				limitAfterSorting: select.orderBy ? enough : 0,
				onlyCount: !select.prewhere && !select.where && this.#count !== undefined,
				maxBlockSize,
				stage: this.#from,
				singleStream,
				...(streaming && {
					streaming: {
						seekTo: streaming.seekTo,
						backfill: settings.bool("enable_backfill_from_historical_store"),
						inOrder: streaming.inOrder,
					},
					changes: streaming.tracksChanges ? { dropLateRows: true } : undefined,
				}),
			});
			if (replay) this.#step = new ReplayStep(this.#step, replay);
		} else throw new DbError("LOGICAL_ERROR", "Logical error in InterpreterSelectQuery: nowhere to read");
		if (this.#from === "fetch_columns") this.#compute(reading.aliases, "Add stream aliases");
	}

	/** Sorts and limits rows that another server will put together with those of others. */
	#sortAhead(): void {
		const { select } = this.#query;
		if (this.#analyzer.hasAggregation || this.#analysis.having || this.#analyzer.hasWindows) return;
		if (isAfter(this.#to, "with_mergeable_state")) return;
		if (select.orderBy) this.#sort();
		if (select.orderBy && select.limit) this.#distinct(false, true);
		if (select.limitBy) this.#limitBy();
		const rows = select.limit && rowsWithin(this.#limits);
		if (rows) this.#limitEarly(rows, 0);
	}

	/** Leaves out columns that the server that does the rest does not need, such as the keys of `LIMIT BY`. */
	#keepWanted(): void {
		if (this.#to === "fetch_columns" || this.#to === "complete") return;
		if (this.#to === "with_mergeable_state" && this.#analyzer.hasAggregation) return;
		const { header } = this.#step;
		const wanted = (this.#analysis.beforeWindow ?? this.#analysis.beforeOrderBy)?.outputs.map(({ name, type }) => ({ name, type }));
		if (!wanted || header.length === wanted.length) return;
		const { context } = this.#analyzer;
		this.#compute(ActionsDag.converting(context, header, wanted, "name", castFunction(), types.string), "");
	}

	/** `LIMIT` ahead of other steps. Without the offset for steps that still need the rows that it skips. */
	#limitEarly(limit: number, offset: number, name = "with"): void {
		const { streaming } = this.#query;
		const Step = streaming ? StreamingLimitStep : LimitStep;
		this.#step = new Step(this.#step, limit, offset, {}, `preliminary ${streaming ? "Streaming " : ""}LIMIT (${name} OFFSET)`);
	}

	/** Everything up to the aggregation; servers can do it for each part of the rows on its own. */
	#addFirstStage(): void {
		const { reading, additionalFilter, replicaFilter, joinPlan } = this.#query;
		const analysis = this.#analysis;
		this.#watchWindows();
		if (!this.#query.options.onlyAnalyze) this.#filter(reading.rowFilter, "Row-level security filter");
		this.#filter(additionalFilter, "Additional filter");
		this.#filter(replicaFilter, "Parallel replica custom key filter");
		this.#compute(analysis.beforeArrayJoin, "Before ARRAY JOIN");
		if (analysis.arrayJoin) {
			const { columns, left } = analysis.arrayJoin;
			const unaligned = this.#settings.bool("enable_unaligned_array_join");
			this.#step = new ArrayJoinStep(this.#step, [...columns], { left, unaligned });
		}
		this.#compute(analysis.beforeJoin, "Before JOIN");
		this.#compute(analysis.convertBeforeJoin, "Convert JOIN columns");
		if (joinPlan) this.#step = joinPlan.addTo(this.#step);
		this.#filter(analysis.where, "WHERE");
		this.#shuffle();

		if (this.#analyzer.hasAggregation) {
			if (this.#query.streaming) this.#aggregateStream();
			else this.#aggregate();
		} else if (this.#analyzer.hasWindows) this.#compute(analysis.beforeWindow, "Before window functions");
		else {
			this.#compute(analysis.beforeOrderBy, "Before ORDER BY");
			this.#distinct(true, true);
		}
		this.#sortAhead();
	}

	async #addSecondStage(isFirst: boolean): Promise<void> {
		const { select } = this.#query;
		const analysis = this.#analysis;
		const { hasAggregation, hasWindows } = this.#analyzer;
		const isAggregated = isAfter(this.#from, "with_mergeable_state");
		if (isAggregated) {
			if (hasWindows) {
				throw new DbError("NOT_IMPLEMENTED", "Window functions does not support processing from WithMergeableStateAfterAggregation");
			}
		} else {
			if (hasAggregation) {
				if (!isFirst) this.#mergeAggregated();
				this.#finishAggregation();
			} else if (select.withTotals || select.withRollup || select.withCube || select.groupingSets) {
				throw new DbError("NOT_IMPLEMENTED", "WITH TOTALS, ROLLUP, CUBE or GROUPING SETS are not supported without aggregation");
			}
			if (hasAggregation) this.#compute(analysis.beforeWindow, "Before window functions");
			if (hasAggregation || hasWindows) {
				this.#window();
				this.#compute(analysis.beforeOrderBy, "Before ORDER BY");
				this.#distinct(true, true);
			}
		}
		if (select.orderBy) {
			if (isAggregated) this.#mergeSorted("after aggregation stage for ORDER BY");
			else if (!isFirst && !hasAggregation && !hasWindows && !select.withTotals) this.#mergeSorted("for ORDER BY, without aggregation");
			else this.#sort();
		}

		const appliesLimit = this.#to !== "after_aggregation";
		const appliesOffset = this.#to !== "after_aggregation_and_limit";
		const hasArrayJoin = select.from?.some(({ kind }) => kind === "array_join");
		const fill = this.#order.filter(({ fill: described }) => described);
		const extremes = this.#settings.bool("extremes");
		const { limit, offset } = this.#limits;
		// The limit goes first if nothing that follows needs more rows.
		const isEarly = select.limit && !select.limitWithTies && !select.distinct && !select.limitBy && !extremes && fill.length === 0;
		const limitsEarly = appliesLimit && isEarly && !hasTotalsInFrom(select) && !hasArrayJoin;
		if (limitsEarly) {
			const rows = rowsWithin(this.#limits);
			if (appliesOffset) this.#limitEarly(limit, offset, "without");
			else if (rows !== undefined) this.#limitEarly(rows, 0);
		}
		if (!isAggregated) {
			this.#distinct(false, false);
			if (select.limitBy) this.#limitBy();
		}
		if (fill.length > 0) await this.#fill(fill);
		if (select.limitWithTies && appliesOffset) this.#limit();
		if (this.#to === "complete") this.#compute(analysis.projection, "Projection");
		if (extremes) this.#step = new ExtremesStep(this.#step);
		if (appliesLimit && appliesOffset && !limitsEarly && !select.limitWithTies) this.#limit();
		if (appliesOffset && !select.limit && select.offset) {
			this.#step = new (this.#query.streaming ? StreamingOffsetStep : OffsetStep)(this.#step, offset);
		}
	}

	get #keys(): string[] {
		return this.#analyzer.keys.map(({ name }) => name);
	}

	/** Groups beyond `max_rows_to_group_by` go to a row of their own, to count them in the totals. */
	get #hasOverflowRow(): boolean {
		return Boolean(
			this.#query.select.withTotals &&
				this.#settings.number("max_rows_to_group_by") > 0 &&
				this.#settings.string("group_by_overflow_mode") === "any" &&
				this.#settings.string("totals_mode") !== "after_having_exclusive",
		);
	}

	/** The aggregation gives results at once, and not states. */
	get #isFinal(): boolean {
		const { withTotals, withRollup, withCube } = this.#query.select;
		return isAfter(this.#to, "with_mergeable_state") && !withTotals && !withRollup && !withCube;
	}

	#aggregationParams(isSubtotal = false) {
		const settings = this.#settings;
		const keys = this.#keys;
		const { aggregates } = this.#analyzer;
		return aggregationParams(settings, keys, isSubtotal ? aggregates.map((aggregate) => ({ ...aggregate, arguments: [] })) : aggregates, {
			overflowRow: !isSubtotal && this.#hasOverflowRow,
			counters: this.#context.counters,
			emptyResultForEmptySet:
				settings.bool("empty_result_for_aggregation_by_empty_set") ||
				(settings.bool("empty_result_for_aggregation_by_constant_keys_on_empty_set") &&
					keys.length === 0 &&
					this.#query.select.hasConstantKeys === true),
		});
	}

	get #inOrderOfBuckets(): boolean {
		const settings = this.#settings;
		return (
			this.#to === "with_mergeable_state" &&
			(settings.bool("distributed_aggregation_memory_efficient") || settings.bool("enable_memory_bound_merging_of_aggregation_results"))
		);
	}

	/** `EMIT` with its defaults. */
	get #emit(): EmitParams {
		const { select, streaming } = this.#query;
		this.#emitParams ??= makeEmitParams(select.emit, streaming!.window, this.#analyzer.hasAggregation);
		return this.#emitParams;
	}

	/** Aggregations by windows need to know how far the time has come before anything can drop rows. */
	#watchWindows(): void {
		const { streaming, joinPlan } = this.#query;
		if (!streaming?.window || streaming.ownEmit || !this.#analyzer.hasAggregation) return;
		const { partitionBy, shuffleBy } = this.#analysis;
		// The rows can be split ahead of the join if the keys are all from the left side.
		const isBeforeJoin = (actions: ActionsDag): boolean =>
			!joinPlan ||
			(!joinPlan.joinsStreams && actions.requiredNames.every((name) => this.#step.header.some((column) => column.name === name)));
		if (partitionBy) {
			if (!isBeforeJoin(partitionBy.actions)) {
				const title = { tumble: "Tumble", hop: "Hop", session: "Session" }[streaming.window.kind];
				throw new DbError("NOT_IMPLEMENTED", `The join query with partition by clause doesn't support to use '${title}' window function`);
			}
			this.#splitIntoSubstreams();
		} else if (shuffleBy && isBeforeJoin(shuffleBy.actions)) this.#shuffleByKeys();
		this.#watchTime();
	}

	/** Rows that are split by some of the keys are split by all of them, and substreams are at least as good as `SHUFFLE BY`. */
	#isSplitBy(kind: "light" | "substream", keys: readonly string[]): boolean {
		const { shuffledBy } = this.#step.output;
		const isKind = shuffledBy?.kind === kind || shuffledBy?.kind === "substream";
		return isKind && shuffledBy!.columns.every((name) => keys.includes(name));
	}

	/** `PARTITION BY` and `SHUFFLE BY` after the join and the condition. */
	#shuffle(): void {
		const { partitionBy, shuffleBy } = this.#analysis;
		if (partitionBy && !this.#isSplitBy("substream", partitionBy.keys)) this.#splitIntoSubstreams();
		const isIndependent = this.#settings.bool("allow_independent_shard_processing");
		if (shuffleBy && !isIndependent && !this.#isSplitBy("light", shuffleBy.keys)) this.#shuffleByKeys();

		const { streaming, joinPlan } = this.#query;
		if (!streaming) return;
		const { window, ownEmit, readsAggregation } = streaming;
		// An aggregation in the subquery sets the pace of this one.
		if (this.#analyzer.hasAggregation && !window && !ownEmit && (joinPlan || !readsAggregation)) this.#watchTime();
	}

	#splitIntoSubstreams(): void {
		const { actions, keys } = this.#analysis.partitionBy!;
		this.#compute(actions, "Before PARTITION BY");
		this.#step = new SubstreamShufflingStep(this.#step, keys, this.#substreams);
	}

	get #substreams(): number {
		return Math.max(this.#settings.number("max_threads"), 1);
	}

	#shuffleByKeys(): void {
		const { actions, keys } = this.#analysis.shuffleBy!;
		this.#compute(actions, "Before SHUFFLE BY");
		const streams = this.#settings.number("substreams") || this.#settings.number("max_threads");
		this.#step = new LightShufflingStep(this.#step, keys, streams);
	}

	/** Each key has a session of its own with `EMIT AFTER SESSION CLOSE`, so there is no common watermark. */
	#watchTime(): void {
		if (this.#emit.mode === "after session close") return;
		this.#step = new WatermarkStep(this.#step, this.#emit, !this.#settings.bool("emit_during_backfill"));
	}

	#aggregateStream(): void {
		if (!this.#isFinal) throw new DbError("UNSUPPORTED", "Distributed merge is not implemented for streaming query");
		if (this.#hasOverflowRow) throw new DbError("UNSUPPORTED", "Overflow aggregation is not implemented for streaming query");
		this.#compute(this.#analysis.beforeAggregation, "Before GROUP BY");
		const params = streamingAggregationParams({
			params: this.#aggregationParams(),
			keys: this.#analyzer.keys,
			input: this.#step.header,
			streaming: this.#query.streaming!,
			emit: this.#emit,
			settings: this.#settings,
		});
		this.#step = new StreamingAggregatingStep(this.#step, params);
	}

	#aggregate(): void {
		const settings = this.#settings;
		this.#compute(this.#analysis.beforeAggregation, "Before GROUP BY");
		let order: SortDescription | undefined;
		if (settings.bool("force_aggregation_in_order")) {
			order = sortDescriptionOfKeys(this.#query.select.groupBy ?? []);
			this.#step = new SortingStep(this.#step, order, 0, sortingSettings(settings), "Enforced sorting for aggregation in order");
		}
		const params = this.#aggregationParams();
		const { shuffledBy } = this.#step.output;
		this.#step = new AggregatingStep(this.#step, params, {
			final: this.#isFinal,
			groupingSets: this.#analyzer.groupingSets,
			maxThreads: settings.number("max_threads"),
			memoryBoundMerging: settings.bool("enable_memory_bound_merging_of_aggregation_results"),
			inOrderOfBuckets: this.#inOrderOfBuckets,
			evenInput: this.#query.table?.features.evenReading,
			shuffled: settings.bool("allow_independent_shard_processing") || this.#isSplitBy("light", params.keys),
			...(order && { inputOrder: order, groupOrder: order }),
		});
		if (shuffledBy?.kind === "substream") {
			this.#step = new SubstreamShufflingStep(this.#step, this.#analysis.partitionBy?.keys ?? [], this.#substreams);
		}
	}

	#mergeAggregated(): void {
		const settings = this.#settings;
		const { table, select } = this.#query;
		const maxThreads = settings.number("max_threads");
		const byBuckets = table?.features.remote && !select.groupingSets && settings.bool("distributed_aggregation_memory_efficient");
		const bucketThreads = byBuckets ? settings.number("aggregation_memory_efficient_merge_threads") || maxThreads : 0;
		const params = this.#aggregationParams();
		const keys = select.groupingSets ? [GROUPING_SET_COLUMN, ...params.keys] : params.keys;
		this.#step = new MergingAggregatedStep(this.#step, { ...params, keys }, { final: this.#isFinal, maxThreads, bucketThreads });
	}

	/** `WITH TOTALS`, `ROLLUP`, `CUBE` and `HAVING`. */
	#finishAggregation(): void {
		const { select } = this.#query;
		const { having } = this.#analysis;
		if (this.#isFinal) {
			this.#filter(having, "HAVING");
			return;
		}
		if (select.withTotals) {
			this.#step = new TotalsHavingStep(this.#step, {
				aggregates: this.#analyzer.aggregates,
				overflowRow: this.#hasOverflowRow,
				mode: totalsModeFrom(this.#settings),
				autoThreshold: this.#settings.number("totals_auto_threshold"),
				final: !select.withRollup && !select.withCube,
				actions: having?.actions,
				filterColumn: having?.column ?? "",
				removeFilter: having?.remove ?? false,
			});
		}
		if (select.withRollup) this.#step = new RollupStep(this.#step, this.#aggregationParams(true), true);
		else if (select.withCube) this.#step = new CubeStep(this.#step, this.#aggregationParams(true), true);
		if (select.withRollup || select.withCube) this.#filter(having, "HAVING");
	}

	#window(): void {
		const windows = [...this.#analyzer.windows].sort(compareWindows);
		for (const [i, window] of windows.entries()) {
			const order = window.fullSort;
			if (order.length > 0 && (i === 0 || !isPrefix(order, windows[i - 1]!.fullSort))) {
				const settings = sortingSettings(this.#settings);
				this.#step = new SortingStep(this.#step, order, 0, settings, `Sorting for window '${window.name}'`);
			}
			this.#step = new WindowStep(this.#step, window, `Window step for window '${window.name}'`);
		}
	}

	#sort(): void {
		const limit = limitForSorting(this.#query.select, this.#context);
		if (this.#query.streaming) {
			this.#step = new StreamingSortingStep(this.#step, this.#order, limit, "Streaming Sorting for ORDER BY");
			return;
		}
		const sorting = new SortingStep(this.#step, this.#order, limit, sortingSettings(this.#settings), "Sorting for ORDER BY");
		const { table, subquery, rows, select } = this.#query;
		const isFinal = select.from?.some((element) => element.kind === "table" && element.table?.final);
		const isPlain = !subquery && !rows && !isFinal && !this.#analyzer.hasAggregation && !this.#analyzer.hasWindows;
		sorting.readsTable = isPlain && table?.metadata.sortingKey !== undefined;
		this.#step = sorting;
	}

	#mergeSorted(what: string): void {
		const limit = limitForSorting(this.#query.select, this.#context);
		this.#step = SortingStep.merge(this.#step, this.#order, limit, sortingSettings(this.#settings), `Merge sorted streams ${what}`);
	}

	#distinct(isBeforeOrder: boolean, preliminary: boolean): void {
		const { select } = this.#query;
		if (!select.distinct) return;
		this.#step = new DistinctStep(this.#step, this.#analysis.selected, {
			limits: sizeLimits(this.#settings, "max_rows_in_distinct", "max_bytes_in_distinct", "distinct_overflow_mode"),
			limitHint: !select.orderBy || !isBeforeOrder ? (rowsWithin(this.#limits) ?? 0) : 0,
			preliminary,
			inOrder: this.#settings.bool("optimize_distinct_in_order"),
		});
	}

	#limitBy(): void {
		const { select } = this.#query;
		this.#compute(this.#analysis.beforeLimitBy, "Before LIMIT BY");
		const { limit, offset } = limitByOf(select, this.#context);
		this.#step = new LimitByStep(this.#step, limit, offset, select.limitBy!.by.map(columnName));
	}

	async #fill(fill: SortDescription): Promise<void> {
		const { select, source, header, resolved, rewriteContext } = this.#query;
		const interpolate = await describeInterpolate(select, source, header, resolved.aliases, this.#context, rewriteContext);
		const bySortingPrefix = this.#settings.bool("use_with_fill_by_sorting_prefix");
		this.#step = new FillingStep(this.#step, this.#order, fill, { interpolate, bySortingPrefix });
	}

	#limit(): void {
		const { select } = this.#query;
		if (!select.limit) return;
		const { limit, offset } = this.#limits;
		// The totals would be about only a part of the rows otherwise.
		const alwaysReadTillEnd = select.withTotals ? !select.orderBy : hasTotalsInFrom(select);
		const withTies = select.limitWithTies ?? false;
		const { streaming } = this.#query;
		const title = `${streaming ? "Streaming " : ""}LIMIT WITH TIES`;
		if (withTies && !select.orderBy) throw new DbError("LOGICAL_ERROR", `${title} without ORDER BY`);
		const options = { alwaysReadTillEnd, withTies, order: withTies ? this.#order : [] };
		this.#step = new (streaming ? StreamingLimitStep : LimitStep)(this.#step, limit, offset, options, withTies ? title : "");
	}
}

/** Names and types without constants. */
export const plainHeader = (header: Header): Header => header.map(({ name, type }) => ({ name, type }));
