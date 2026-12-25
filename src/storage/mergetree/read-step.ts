import type { Header, NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { bandwidth } from "../../interpreter/bandwidth.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { JsonMap } from "../../processors/json-text.ts";
import type { Operator } from "../../processors/operator.ts";
import { ChunksSource } from "../../processors/operators/sources.ts";
import { PipelineModel } from "../../processors/pipeline-model.ts";
import { type ExplainLines, FilterableSource, type InputOrder, type PlanOutput } from "../../processors/plan.ts";
import { resolveSubcolumn } from "../../types/subcolumns.ts";
import type { ColumnsDescription } from "../columns.ts";
import { type ReadRequest, streamsOf } from "../table.ts";
import type { MergingRules } from "./merging-rules.ts";
import type { DataPart } from "./part.ts";
import { headerAfter, type ReadFilter, type ReadPlan } from "./part-stream.ts";
import { conditionsOf } from "./read-filters.ts";
import { type MergeGroup, MergePartsOperator, ReadPartsOperator } from "./read-operator.ts";
import { shareParts } from "./read-pool.ts";
import type { PartSchema } from "./schema.ts";
import {
	buildIndexes,
	checkPartitions,
	checkReaders,
	type Indexes,
	type IndexStep,
	type LargeReaders,
	type SelectedPart,
	type Selection,
	selectGranules,
} from "./select.ts";
import { virtualColumns } from "./virtuals.ts";

/** Parts and what is needed to know about their table to read them. */
export interface PartSource {
	/** `database.table` */
	readonly name: string;
	readonly schema: PartSchema;
	readonly columns: ColumnsDescription;
	readonly rules: MergingRules;
	/** In the order of their block numbers. */
	readonly parts: readonly DataPart[];
	/** Number of the shard if the table is part of a stream. */
	readonly shard?: number | undefined;
	/** A stream with a key. `compact_kv_stream` reads it like `FINAL` does. */
	readonly keyed?: boolean | undefined;
	/** The last block of each partition that is read. */
	readonly lastBlocks?: ReadonlyMap<string, number> | undefined;
	/** New names of columns that a part has under older names. */
	readonly renames?: ReadPlan["renames"];
	/** What errors call the step, if it is not part of a query. */
	readonly nameInErrors?: string;
	readonly readers?: LargeReaders | undefined;
	/** Called once the operators, which look after the parts themselves, are there. */
	readonly release?: (() => void) | undefined;
}

/** What `EXPLAIN ESTIMATE` tells about a table. */
export interface ReadEstimate {
	readonly parts: number;
	readonly rows: number;
	readonly marks: number;
}

const marksOf = ({ ranges }: SelectedPart): number => ranges.reduce((total, { begin, end }) => total + end - begin, 0);
const rowsOf = ({ part, ranges }: SelectedPart): number => part.granularity.rowsInRanges(ranges);
const sum = (parts: readonly SelectedPart[], of: (part: SelectedPart) => number): number => parts.reduce((all, part) => all + of(part), 0);

/** Marks that one stream should read at least, so that it is worth to have more than one. */
function marksForStream(parts: readonly SelectedPart[], { settings: storage }: PartSchema, { settings }: QueryContext): number {
	const adaptive = parts.filter(({ part }) => part.content.markType.adaptive).length;
	const granularityBytes = adaptive > Math.floor(parts.length / 2) ? storage.number("index_granularity_bytes") : 0;
	const rows = settings.number("merge_tree_min_rows_for_concurrent_read");
	const bytes = settings.number("merge_tree_min_bytes_for_concurrent_read");
	const marks = Math.max(1, Math.ceil(rows / storage.number("index_granularity")));
	return granularityBytes > 0 ? Math.max(marks, Math.ceil(bytes / granularityBytes)) : marks;
}

const indent = "  ";

/** Reads tables of the MergeTree family. */
export class ReadFromMergeTree extends FilterableSource {
	readonly name = "ReadFromMergeTree";
	override readonly sortingKey: FilterableSource["sortingKey"];
	readonly source: PartSource;
	readonly #request: ReadRequest;
	readonly #virtuals: ReadonlyMap<string, NameAndType>;
	readonly #filters: readonly ReadFilter[];
	readonly #header: Header;
	#indexes: Indexes | undefined;
	#selection: Selection | undefined;

	constructor(source: PartSource, request: ReadRequest) {
		super();
		const { schema, name } = source;
		const { metadata } = schema;
		this.source = source;
		this.#request = request;
		this.description = name;
		this.sortingKey = metadata.sortingKey && { names: metadata.sortingKey.names, actions: metadata.sortingKey.actions };
		this.#virtuals = new Map(virtualColumns(schema).map((column) => [column.name, column]));
		if (request.columns.includes("_partition_value") && schema.partitionTypes.length === 0) {
			const table = name.slice(name.indexOf(".") + 1);
			throw new DbError(
				"NO_SUCH_COLUMN_IN_STREAM",
				`Missing column \`_partition_value\` because there is no partition column in stream ${table}`,
			);
		}

		const { prewhere, columns } = request;
		this.#filters = prewhere ? [...(prewhere.rowFilter ? [prewhere.rowFilter] : []), prewhere] : [];
		const needed = new Set(this.#filters.flatMap(({ actions }) => actions.requiredNames));
		const isLate = (column: string): boolean => this.#virtuals.has(column) && !needed.has(column);
		const early = headerAfter(this.#headerOf(columns.filter((column) => !isLate(column))), this.#filters, new Set());
		const dropped = new Set<string>();
		if (prewhere?.removeColumn) dropped.add(prewhere.column);
		if (prewhere?.rowFilter && prewhere.rowFilter.column !== prewhere.column) dropped.add(prewhere.rowFilter.column);
		// `_sample_factor` comes last, and what is different in each row comes before what is the same in a whole part.
		const places = ["_part_offset", "_row_exists", ...this.#virtuals.keys()].filter((column) => column !== "_sample_factor");
		const late = columns.filter(isLate).sort((a, b) => place(places, a) - place(places, b));
		this.#header = [...early.filter((column) => !dropped.has(column.name)), ...this.#headerOf(late)];
	}

	#headerOf(names: readonly string[]): NameAndType[] {
		const { columns } = this.source;
		return names.map((name) => {
			const virtual = this.#virtuals.get(name);
			if (virtual) return virtual;
			const type = columns.get(name)?.type ?? resolveSubcolumn(columns, name)?.part.type;
			if (!type) throw new DbError("NO_SUCH_COLUMN_IN_STREAM", `There is no column with name ${name} in stream ${this.source.name}`);
			return { name, type };
		});
	}

	protected override computeOutput(): PlanOutput {
		return { header: this.#header, streaming: false, sorted: this.keyOrder(this.#header) };
	}

	override get ownFilter(): ReadFilter | undefined {
		return this.#request.prewhere;
	}

	override async useFilters(context: QueryContext): Promise<void> {
		const { schema, parts, lastBlocks } = this.source;
		const { query, final, additionalFilter: additional } = this.#request;
		const usesAll = !query || context.settings.bool("query_plan_optimize_primary_key");
		const { all, own } = conditionsOf(
			{ before: this.#filters, after: this.filters, additional, where: query?.where, usesAll, laterAreForKey: this.filtersAreForKey },
			context,
		);
		const table = query?.from?.find((element) => element.kind === "table")?.table;
		const sample = table?.sample && { size: table.sample, offset: table.sampleOffset };
		this.#indexes = await buildIndexes(parts, { schema, context, filter: all, keyFilter: own, query, final, sample, lastBlocks });
	}

	override async prepare(context: QueryContext): Promise<void> {
		if (!this.#indexes) await this.useFilters(context);
		this.#selection = await selectGranules(this.#indexes!);
	}

	/** What is read. There after {@link prepare}. */
	get selection(): Selection {
		if (!this.#selection) throw new DbError("LOGICAL_ERROR", "Parts to read have not been chosen yet");
		return this.#selection;
	}

	/** Whether only the last row of each key is wanted. */
	#isFinal({ settings }: QueryContext): boolean {
		return this.#request.final || (this.source.keyed === true && settings.bool("compact_kv_stream"));
	}

	/** How many streams Proton would read with. */
	#streams({ settings }: QueryContext, inOrder: boolean): number {
		const streams = streamsOf(this.#request);
		const most = settings.number("max_streams_for_merge_tree_reading");
		if (most === 0) return streams;
		const isAsync = settings.bool("allow_asynchronous_read_from_io_pool_for_merge_tree") && !inOrder;
		return isAsync ? Math.max(streams, most) : Math.min(streams, most);
	}

	/** Streams for reading in any order. */
	#plainStreams(parts: readonly SelectedPart[], context: QueryContext): number {
		const streams = this.#streams(context, false);
		if (streams === 1) return 1;
		const marks = sum(parts, marksOf);
		const least = marksForStream(parts, this.source.schema, context);
		return marks < streams * least && parts.length < streams ? Math.max(Math.ceil(marks / least), parts.length) : streams;
	}

	/** The parts in the order in which their rows come if no other is asked for. */
	#plainOrder(parts: readonly SelectedPart[], context: QueryContext): readonly SelectedPart[] {
		if (parts.length === 1 || this.inputOrder || this.#isFinal(context)) return parts;
		const streams = this.#plainStreams(parts, context);
		return streams === 1 ? parts : shareParts(parts, streams, marksForStream(parts, this.source.schema, context));
	}

	/** Parts that have to be merged with each other for `FINAL`. */
	#finalGroups(parts: readonly SelectedPart[], { settings }: QueryContext): MergeGroup[] {
		if (!settings.bool("do_not_merge_across_partitions_select_final")) return [{ parts, merges: true }];
		const groups: SelectedPart[][] = [];
		for (const part of parts) {
			const last = groups.at(-1);
			if (last && last[0]!.part.name.partition === part.part.name.partition) last.push(part);
			else groups.push([part]);
		}
		// A part that was merged before has nothing to merge any more.
		return groups.map((group) => ({ parts: group, merges: group.length > 1 || group[0]!.part.name.level === 0 }));
	}

	build(_inputs: readonly Operator[], context: QueryContext): Operator {
		const operator = this.#build(context);
		this.source.release?.();
		return operator;
	}

	#checkLimits(context: QueryContext): void {
		const { schema, readers } = this.source;
		checkPartitions(this.selection, schema, context.settings);
		if (readers) checkReaders(readers, sum(this.selection.parts, marksOf), schema, context);
	}

	#build(context: QueryContext): Operator {
		const { parts, sample, sampleFactor } = this.selection;
		const { schema, columns, rules, shard = 0, renames } = this.source;
		context.counters.add("SelectedParts", parts.length);
		context.counters.add(
			"SelectedRanges",
			sum(parts, ({ ranges }) => ranges.length),
		);
		context.counters.add("SelectedMarks", sum(parts, marksOf));
		this.#checkLimits(context);
		if (parts.length === 0) return new ChunksSource("NullSource", this.#header, []);

		const { columns: names, limit, maxBlockSize } = this.#request;
		const final = this.#isFinal(context);
		const { metadata } = schema;
		const { inputOrder } = this;
		const isMerged = final || (inputOrder !== undefined && parts.length > 1);
		const keep = new Set(sample?.actions.requiredNames);
		if (isMerged) for (const name of metadata.sortingKey?.actions.requiredNames ?? []) keep.add(name);
		if (final) for (const name of [rules.sign, rules.version]) if (name) keep.add(name);

		const { progress } = context;
		const { quota } = context.root;
		const count = (rows: number, bytes: number): void => {
			progress.readRows += rows;
			progress.readBytes += bytes;
			quota?.use("read_rows", rows);
			quota?.use("read_bytes", bytes);
		};
		const reversed = !final && inputOrder?.direction === -1;
		const plan: Omit<ReadPlan, "onRead"> = {
			context,
			columns,
			names: [...new Set([...names, ...keep])],
			virtuals: new Map(Array.from(this.#virtuals.values(), ({ name, type }) => [name, type])),
			filters: this.#filters,
			keep,
			withDeleted: !context.settings.bool("apply_deleted_mask"),
			sampleFactor,
			shard,
			maxRows: maxBlockSize,
			maxBytes: context.settings.number("preferred_block_size_bytes"),
			limitOf: (files) => bandwidth(context, files.prepare ? "remote read" : "local read"),
			maxColumnBytes: context.settings.number("preferred_max_column_in_block_size_bytes"),
			startsSmall: !final && inputOrder !== undefined && (reversed || (inputOrder.limit > 0 && inputOrder.limit < maxBlockSize)),
			reversed,
			renames,
		};
		if (!inputOrder) {
			const rows = parts.map(rowsOf).map((all) => (limit > 0 ? Math.min(limit, all) : all));
			const total = rows.reduce((all, one) => all + one, 0);
			const isPooled = !final && this.#plainStreams(parts, context) > 1;
			progress.totalRowsToRead += isPooled && limit > 0 ? Math.min(limit, total) : total;
		}
		const options = { name: this.#sourceName(context), header: this.#header, plan, sample, count };
		if (!isMerged) return new ReadPartsOperator(reversed ? parts.toReversed() : this.#plainOrder(parts, context), options);

		const { sortingKey } = metadata;
		const extra = this.#headerOf([...keep].filter((name) => !this.#header.some((column) => column.name === name)));
		const known = new Set([...this.#header, ...extra].map(({ name }) => name));
		const keyNames = sortingKey?.names ?? [];
		return new MergePartsOperator({
			...options,
			// Without FINAL Proton hands out the last parts first, so that rows with the same key come from them first.
			groups: final ? this.#finalGroups(parts, context) : [{ parts: parts.toReversed(), merges: true }],
			merged: [...this.#header, ...extra, ...schema.sortingKey.filter(({ name }) => !known.has(name))],
			keys: final ? keyNames : keyNames.slice(0, inputOrder!.prefix),
			keyActions: sortingKey!.actions,
			rules: final ? rules : { mode: "ordinary" },
			versionKey: schema.versionKey(rules.version),
			turnsAround: final && inputOrder?.direction === -1,
		});
	}

	#sourceName(context: QueryContext): string {
		if (this.source.nameInErrors) return this.source.nameInErrors;
		const { inputOrder } = this;
		const final = this.#isFinal(context);
		const isPooled = !final && !inputOrder && this.#plainStreams(this.selection.parts, context) > 1;
		const [pool, algorithm] = isPooled
			? ["ReadPool", "Thread"]
			: ["ReadPoolInOrder", !final && inputOrder?.direction === -1 ? "InReverseOrder" : "InOrder"];
		return `MergeTreeSelect(pool: ${pool}, algorithm: ${algorithm})`;
	}

	/** How many streams have a share of the parts when they are read in order, and how many parts each of them reads. */
	#orderedStreams(parts: readonly SelectedPart[], order: InputOrder, context: QueryContext): number[] {
		const least = marksForStream(parts, this.source.schema, context);
		const streams = this.#streams(context, true);
		const share = Math.floor((sum(parts, marksOf) - 1) / streams) + 1;
		const left = parts.map((part) => ({ marks: marksOf(part), rows: rowsOf(part) }));
		const counts: number[] = [];
		for (let i = 0; i < streams && left.length > 0; i++) {
			let needed = share;
			let count = 0;
			while (needed > 0 && left.length > 0) {
				const part = left.at(-1)!;
				if (part.marks >= least && needed < least) needed = least;
				if (part.marks > needed && part.marks - needed < least) needed = part.marks;
				count++;
				if (part.marks <= needed || (order.limit > 0 && order.limit < part.rows)) {
					needed -= part.marks;
					left.pop();
				} else {
					part.marks -= needed;
					needed = 0;
				}
			}
			counts.push(count);
		}
		return counts;
	}

	override modelPipeline(_inputs: readonly PipelineModel[], context: QueryContext): PipelineModel {
		this.#checkLimits(context);
		const { parts, sample, sampleFactor } = this.selection;
		const { inputOrder } = this;
		const header = this.#header;
		if (parts.length === 0) return new PipelineModel(header).source("NullSource", 1);
		const name = this.#sourceName(context);
		const { prewhere, columns } = this.#request;
		const final = this.#isFinal(context);
		const model = new PipelineModel(header);
		let projects = columns.includes("_sample_factor") || sampleFactor !== 1 || sample !== undefined;
		if (final) {
			const { rules } = this.source;
			for (const { parts: group, merges } of this.#finalGroups(parts, context)) {
				const streams = new PipelineModel(header).source(name, group.length).simple("ExpressionTransform");
				if (merges) {
					streams.transform(finalTransforms[rules.mode], 1);
					if (rules.mode === "replacing" && context.settings.bool("enable_vertical_final")) streams.simple("SelectByIndicesTransform");
				}
				for (const processor of streams.take()) model.add(processor);
				model.streams += streams.streams;
			}
			projects = true;
		} else if (inputOrder) {
			const counts = this.#orderedStreams(parts, inputOrder, context);
			const twoLevels = parts.length > context.settings.number("read_in_order_two_level_merge_threshold");
			for (const count of counts) {
				const streams = new PipelineModel(header).source(name, count);
				if (inputOrder.direction === -1) streams.simple("ReverseTransform");
				if (twoLevels) {
					streams.simple("ExpressionTransform");
					if (count > 1) streams.transform("MergingSortedTransform", 1);
				}
				for (const processor of streams.take()) model.add(processor);
				model.streams += streams.streams;
			}
			const outputs = new Set(prewhere?.actions.outputs.map((node) => node.name));
			if (twoLevels || prewhere?.actions.requiredNames.some((column) => !outputs.has(column))) projects = true;
		} else {
			const streams = this.#plainStreams(parts, context);
			if (streams > 1) {
				model.source(name, streams);
				const most = context.settings.number("max_streams_for_merge_tree_reading");
				const outputs = Math.min(most, streamsOf(this.#request));
				if (most > 0 && outputs < streams) model.resize(outputs);
			} else {
				model.source(name, parts.length);
				if (parts.length > 1) model.transform("Concat", 1);
			}
		}
		if (sample) model.simple("FilterTransform");
		return projects ? model.simple("ExpressionTransform") : model;
	}

	estimate(context: QueryContext): ReadEstimate {
		this.#checkLimits(context);
		const { parts } = this.selection;
		return { parts: parts.length, rows: sum(parts, rowsOf), marks: sum(parts, marksOf) };
	}

	get #readType(): string {
		const { inputOrder } = this;
		if (!inputOrder) return "Default";
		return inputOrder.direction === -1 ? "InReverseOrder" : "InOrder";
	}

	override describeActions(): ExplainLines {
		const last = this.selection.steps.at(-1);
		return [`ReadType: ${this.#readType}`, ...(last ? [`Parts: ${last.parts}`, `Granules: ${last.granules}`] : [])];
	}

	override describeActionsJson(map: JsonMap): void {
		const last = this.selection.steps.at(-1);
		map.add("Read Type", this.#readType);
		if (last) map.add("Parts", last.parts).add("Granules", last.granules);
	}

	/** Indexes, each with what was left before it. */
	get #indexSteps(): { step: IndexStep; before: IndexStep }[] {
		const { steps } = this.selection;
		return steps.slice(1).map((step, i) => ({ step, before: steps[i]! }));
	}

	override describeIndexes(): ExplainLines {
		const steps = this.#indexSteps;
		if (steps.length === 0) return [];
		const lines = ["Indexes:"];
		for (const { step, before } of steps) {
			const { type, name, description, keys = [], condition, parts, granules } = step;
			lines.push(indent + type);
			const add = (text: string): number => lines.push(indent + indent + text);
			if (name) add(`Name: ${name}`);
			if (description) add(`Description: ${description}`);
			if (keys.length > 0) add(`Keys: ${name ?? ""}`);
			for (const key of keys) add(indent + key);
			if (condition) add(`Condition: ${condition}`);
			add(`Parts: ${parts}/${before.parts}`);
			add(`Granules: ${granules}/${before.granules}`);
		}
		return lines;
	}

	override describeIndexesJson(map: JsonMap): void {
		const steps = this.#indexSteps;
		if (steps.length === 0) return;
		const list = steps.map(({ step, before }) => {
			const { type, name, description, keys = [], condition, parts, granules } = step;
			const result = new JsonMap().add("Type", type);
			if (name) result.add("Name", name);
			if (description) result.add("Description", description);
			if (keys.length > 0) result.add("Keys", [...keys]);
			if (condition) result.add("Condition", condition);
			result.add("Initial Parts", before.parts).add("Selected Parts", parts);
			return result.add("Initial Granules", before.granules).add("Selected Granules", granules);
		});
		map.add("Indexes", list);
	}
}

/** Columns that are not in the list come last. */
const place = (list: readonly string[], name: string): number => (list.includes(name) ? list.indexOf(name) : list.length);

const finalTransforms = {
	ordinary: "MergingSortedTransform",
	collapsing: "CollapsingSortedTransform",
	replacing: "ReplacingSorted",
	versioned_collapsing: "VersionedCollapsingTransform",
} as const;
