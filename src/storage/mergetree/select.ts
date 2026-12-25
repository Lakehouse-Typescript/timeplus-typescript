import type { NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { Settings } from "../../common/settings.ts";
import { allReady, whenReady } from "../../functions/not-ready.ts";
import { ActionsDag } from "../../interpreter/actions.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { SelectQuery } from "../../parser/ast.ts";
import { backQuote } from "../../parser/quoting.ts";
import { types } from "../../types/index.ts";
import { filterBlock, splitFilter } from "../virtual-filter.ts";
import { toBound } from "./fields.ts";
import { CAN_BE_TRUE, IndexSets } from "./filter-tree.ts";
import { IndexReader } from "./index-reader.ts";
import type { HypothesisGranule } from "./indexes/hypothesis.ts";
import { HypothesisCondition } from "./indexes/hypothesis-condition.ts";
import type { SkipIndex } from "./indexes/index.ts";
import { KeyCondition } from "./key-condition.ts";
import { KeySearch, marksForSeek, RangeList } from "./key-search.ts";
import { countMarks, type MarkRange } from "./marks.ts";
import type { DataPart } from "./part.ts";
import { type SampleSize, type Sampling, sampleKey } from "./sampling.ts";
import type { PartSchema } from "./schema.ts";
import { describeParts, partColumns } from "./virtuals.ts";

/** Finds out which granules of which parts a query has to read. */

/** Granules of one part. */
export interface SelectedPart {
	readonly part: DataPart;
	/** `_part_index`: the number of the part among those of the right partitions. */
	readonly index: number;
	readonly ranges: readonly MarkRange[];
}

/** What is left after an index was used, for `EXPLAIN indexes = 1`. */
export interface IndexStep {
	/** `None` stands for the start. */
	readonly type: "None" | "MinMax" | "Partition" | "PrimaryKey" | "Skip";
	readonly name?: string;
	readonly description?: string;
	readonly condition?: string;
	readonly keys?: readonly string[];
	readonly parts: number;
	readonly granules: number;
}

export interface Selection {
	readonly parts: readonly SelectedPart[];
	readonly steps: readonly IndexStep[];
	/** Rows of the sample, among those of the granules. */
	readonly sample?: Sampling["filter"];
	readonly sampleFactor: number;
}

export interface SelectOptions {
	readonly schema: PartSchema;
	readonly context: QueryContext;
	/** All that is known about the rows that are wanted. */
	readonly filter?: ActionsDag | undefined;
	/** The part of it that the primary key is used for. */
	readonly keyFilter?: ActionsDag | undefined;
	readonly query?: SelectQuery | undefined;
	readonly final: boolean;
	readonly sample?: SampleSize | undefined;
	/** Parts with later blocks are not read, nor are partitions that are not in it. */
	readonly lastBlocks?: ReadonlyMap<string, number> | undefined;
}

/** Counts parts and granules that an index leaves. */
class Counter {
	parts = 0;
	granules = 0;

	add(granules: number): void {
		this.parts++;
		this.granules += granules;
	}
}

const offsetHeader: readonly NameAndType[] = [
	{ name: "_part_offset", type: types.uint64 },
	{ name: "_part", type: types.string },
];

/** What a query says about `_part_offset`. Conditions on `_part` only count together with it. */
async function offsetCondition({ filter, context }: SelectOptions): Promise<KeyCondition | undefined> {
	const names = offsetHeader.map(({ name }) => name);
	const own = filter && splitFilter(filter, new Set(names));
	if (!own?.requiredNames.includes("_part_offset")) return undefined;
	return KeyCondition.make(own, names, new ActionsDag(context, offsetHeader), new IndexSets(context), context);
}

/** Reads names with commas between them, with or without quotes, up to something else. Undefined if there are none. */
function parseNames(text: string): string[] | undefined {
	const pattern = /\s*(?:([A-Za-z_]\w*)|(["'`])((?:\\.|\2\2|(?!\2|\\).)*)\2)\s*(,?)/y;
	const names: string[] = [];
	for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
		const [, word, quote, quoted, comma] = match;
		names.push(word ?? quoted!.replaceAll(quote! + quote!, quote!).replace(/\\(.)/g, "$1"));
		if (!comma) break;
	}
	return names.length > 0 ? names : undefined;
}

function namesOfSetting(settings: Settings, name: string): string[] {
	if (!settings.isChanged(name)) return [];
	const names = parseNames(settings.string(name));
	if (names) return names;
	throw new DbError("CANNOT_PARSE_TEXT", `Cannot parse ${name} ('${settings.string(name)}')`);
}

/** A skipping index, or several that are looked at together, with what a query wants of it. */
interface UsefulIndex {
	readonly indexes: readonly SkipIndex[];
	readonly name: string;
	readonly description: string;
	/** Tells for each granule whether it may have rows that match. Takes the values of all indexes for it. */
	check(granules: readonly (readonly unknown[])[]): readonly boolean[];
}

const usesSkipIndexes = ({ final, context: { settings } }: SelectOptions): boolean =>
	settings.bool("use_skip_indexes") && (!final || settings.bool("use_skip_indexes_if_final"));

/** The indexes that can leave out something, the cheapest first. */
async function usefulIndexes(options: SelectOptions): Promise<UsefulIndex[]> {
	if (!usesSkipIndexes(options)) return [];
	const { schema, filter, query, context } = options;
	const ignored = new Set(namesOfSetting(context.settings, "ignore_data_skipping_indices"));
	const useful: UsefulIndex[] = [];
	const hypotheses = new Map<number, SkipIndex[]>();
	for (const index of schema.indexes) {
		const { name, type, granularity } = index.description;
		if (ignored.has(name)) continue;
		if (!index.condition) {
			const same = hypotheses.get(granularity);
			if (same) same.push(index);
			else hypotheses.set(granularity, [index]);
			continue;
		}
		const condition = filter && (await index.condition(filter, context));
		if (!condition || condition.useless) continue;
		useful.push({
			indexes: [index],
			name,
			description: `${type} GRANULARITY ${granularity}`,
			check: (granules) => condition.check(granules.map(([granule]) => granule)),
		});
	}
	const isMinMax = ({ indexes }: UsefulIndex): number => Number(indexes[0]!.description.type === "minmax");
	useful.sort((a, b) => isMinMax(b) - isMinMax(a));
	for (const [granularity, indexes] of hypotheses) {
		const descriptions = indexes.map(({ description }) => description);
		const condition = new HypothesisCondition(descriptions, schema.metadata.constraints ?? [], query);
		useful.push({
			indexes,
			name: "Merged",
			description: `MERGED GRANULARITY ${granularity}`,
			check: (granules) => granules.map((granule) => condition.mayBeTrue(granule as readonly HypothesisGranule[])),
		});
	}
	return useful;
}

function checkForcedIndexes(useful: readonly UsefulIndex[], settings: Settings): void {
	for (const name of namesOfSetting(settings, "force_data_skipping_indices")) {
		if (useful.some(({ indexes }) => indexes[0]!.condition && indexes[0]!.description.name === name)) continue;
		throw new DbError("INDEX_NOT_USED", `Index ${backQuote(name)} is not used and setting 'force_data_skipping_indices' contains it`);
	}
}

/** Leaves the granules that an index cannot rule out. */
async function filterRanges(
	{ indexes, check }: UsefulIndex,
	part: DataPart,
	ranges: readonly MarkRange[],
	settings: Settings,
): Promise<readonly MarkRange[]> {
	const readers: IndexReader[] = [];
	try {
		for (const index of indexes) {
			const reader = IndexReader.open(part, index);
			// The index is younger than the part.
			if (!reader) return ranges;
			readers.push(reader);
		}
		const { granularity } = indexes[0]!.description;
		const places: { readonly range: MarkRange; readonly mark: number }[] = [];
		const granules: unknown[][] = [];
		for (const range of ranges) {
			for (let mark = Math.floor(range.begin / granularity); mark * granularity < range.end; mark++) {
				// A granule of the index can be about the end of one range and the start of the next.
				let granule: unknown[];
				if (places.at(-1)?.mark === mark) granule = granules.at(-1)!;
				else {
					const read = whenReady(() => allReady(readers, (reader) => reader.read(mark)));
					granule = read instanceof Promise ? await read : read;
				}
				granules.push(granule);
				places.push({ range, mark });
			}
		}
		const found = new RangeList(marksForSeek(settings, part.schema));
		check(granules).forEach((mayMatch, i) => {
			if (!mayMatch) return;
			const { range, mark } = places[i]!;
			found.add({ begin: Math.max(range.begin, mark * granularity), end: Math.min(range.end, (mark + 1) * granularity) });
		});
		return found.ranges;
	} finally {
		for (const reader of readers) reader.close();
	}
}

/** Leaves out parts by conditions on `_part`, `_partition_id` and the like. */
async function filterParts(parts: readonly DataPart[], { schema, filter, context }: SelectOptions): Promise<readonly DataPart[]> {
	const own = filter && splitFilter(filter, partColumns);
	if (!own) return parts;
	const { rows, columns } = await filterBlock(describeParts(parts, schema), own, context);
	const wanted = new Set(Array.from({ length: rows }, (_, row) => columns[0]!.column.get(row)));
	return parts.filter(({ name }) => wanted.has(name.toString()));
}

/** What a query says about the partitions of a table. */
interface PartitionConditions {
	/** About the columns of the partition key. */
	readonly minMax: KeyCondition;
	/** About the key itself. */
	readonly pruner: KeyCondition;
}

async function partitionConditions({ schema, context, filter }: SelectOptions): Promise<PartitionConditions | undefined> {
	const { partitionKey } = schema.metadata;
	if (!partitionKey || schema.partitionTypes.length === 0) return undefined;
	const sets = new IndexSets(context);
	const names = schema.partitionColumns.map(({ name }) => name);
	return {
		minMax: await KeyCondition.make(filter, names, new ActionsDag(context, schema.partitionColumns), sets, context),
		pruner: await KeyCondition.make(filter, partitionKey.names, partitionKey.actions, sets, context, { singlePoint: true }),
	};
}

/** Leaves out parts whose partition cannot have rows that match. */
function filterPartitions({ candidates, partitions: conditions, options }: Indexes): { parts: DataPart[]; steps: IndexStep[] } {
	const { schema, context, lastBlocks } = options;
	const { minMax, pruner } = conditions ?? {};
	const names = schema.partitionColumns.map(({ name }) => name);
	if (minMax?.isUseless && pruner!.isUseless && context.settings.bool("force_index_by_date")) {
		const text = `Neither MinMax index by columns (${names.join(", ")}) nor partition expr is used and setting 'force_index_by_date' is set`;
		throw new DbError("INDEX_NOT_USED", text);
	}

	const initial = new Counter();
	const afterMinMax = new Counter();
	const afterPartition = new Counter();
	const partitions = new Map<string, boolean>();
	const mayMatch = ({ name: { partition }, content }: DataPart): boolean => {
		let answer = partitions.get(partition);
		if (answer === undefined) {
			const values = content.partition.map(toBound);
			answer = pruner!.mayBeTrueBetween(values, values);
			partitions.set(partition, answer);
		}
		return answer;
	};
	const selected: DataPart[] = [];
	for (const part of candidates) {
		if (part.rows === 0) continue;
		if (lastBlocks && part.name.maxBlock > (lastBlocks.get(part.name.partition) ?? -1)) continue;
		const { granules } = part.granularity;
		initial.add(granules);
		if (minMax && !(minMax.checkRanges(part.content.ranges.ranges) & CAN_BE_TRUE)) continue;
		afterMinMax.add(granules);
		if (pruner && !mayMatch(part)) continue;
		afterPartition.add(granules);
		selected.push(part);
	}
	const steps: IndexStep[] = [{ type: "None", ...initial }];
	if (minMax) steps.push({ type: "MinMax", ...minMax.describe(), ...afterMinMax });
	if (pruner) steps.push({ type: "Partition", ...pruner.describe(), ...afterPartition });
	return { parts: selected, steps };
}

/** About how many rows a condition leaves: those of granules in the middle of ranges. */
function estimateRows(parts: readonly DataPart[], key: KeyCondition, settings: Settings): number {
	let rows = 0;
	for (const part of parts) {
		for (const { begin, end } of new KeySearch(part, key).ranges(settings)) {
			if (end - begin > 2) rows += part.granularity.rowsIn(begin + 1, end - 1);
		}
	}
	return rows;
}

/** What a query says about the keys and the indexes of a table. */
export interface Indexes {
	readonly options: SelectOptions;
	readonly key: KeyCondition;
	readonly partitions: PartitionConditions | undefined;
	/** Parts that conditions on virtual columns leave. */
	readonly candidates: readonly DataPart[];
	readonly offsets: KeyCondition | undefined;
	readonly useful: readonly UsefulIndex[];
}

/** Finds out what the indexes can tell about the conditions of a query, without a look into them. */
export async function buildIndexes(parts: readonly DataPart[], options: SelectOptions): Promise<Indexes> {
	const { schema, context, keyFilter } = options;
	const names = schema.primaryKey.map(({ name }) => name);
	const { primaryKey, sortingKey } = schema.metadata;
	const actions = (primaryKey ?? sortingKey)?.actions ?? new ActionsDag(context);
	const key = await KeyCondition.make(keyFilter, names, actions, new IndexSets(context), context);
	const partitions = await partitionConditions(options);
	const candidates = await filterParts(parts, options);
	return { options, key, partitions, candidates, offsets: await offsetCondition(options), useful: await usefulIndexes(options) };
}

/** Chooses what has to be read. All rows that match are among it, and some that do not. */
export async function selectGranules(indexes: Indexes): Promise<Selection> {
	const { options, key: condition, candidates, offsets, useful } = indexes;
	const { schema, context, sample } = options;
	const { settings } = context;
	const names = schema.primaryKey.map(({ name }) => name);
	if (candidates.length === 0) return { parts: [], steps: [], sampleFactor: 1 };
	if (condition.isUseless && settings.bool("force_primary_key")) {
		throw new DbError("INDEX_NOT_USED", `Primary key (${names.join(", ")}) is not used and setting 'force_primary_key' is set`);
	}
	if (condition.isNever) return { parts: [], steps: [], sampleFactor: 1 };

	const { parts: left, steps } = filterPartitions(indexes);
	const sampling = sampleKey(condition, sample, schema, context, () => estimateRows(left, condition, settings));
	if (!sampling) return { parts: [], steps, sampleFactor: 1 };
	if (usesSkipIndexes(options)) checkForcedIndexes(useful, settings);

	const { key } = sampling;
	const afterKey = new Counter();
	const afterIndexes = useful.map(() => new Counter());
	const selected: SelectedPart[] = [];
	const choose = async (part: DataPart, index: number): Promise<void> => {
		let ranges: readonly MarkRange[] = new KeySearch(part, key, offsets).ranges(settings);
		if (ranges.length > 0) afterKey.add(countMarks(ranges));
		for (const [i, one] of useful.entries()) {
			if (ranges.length === 0) return;
			ranges = await filterRanges(one, part, ranges, settings);
			if (ranges.length > 0) afterIndexes[i]!.add(countMarks(ranges));
		}
		if (ranges.length > 0) selected.push({ part, index, ranges });
	};
	for (const [index, part] of left.entries()) await choose(part, index);
	if (names.length > 0) steps.push({ type: "PrimaryKey", ...key.describe(), ...afterKey });
	for (const [i, { name, description }] of useful.entries()) steps.push({ type: "Skip", name, description, ...afterIndexes[i]! });
	return { parts: selected, steps, sample: sampling.filter, sampleFactor: sampling.factor };
}

/** Queries that read a lot of a table which wants to have only a few of them at once. */
export interface LargeReaders {
	/** Of the table, for errors. */
	readonly name: string;
	readonly ids: Set<string>;
}

/** Counts a query among the large readers of a table until it ends. */
export function checkReaders({ name, ids }: LargeReaders, marks: number, { settings }: PartSchema, context: QueryContext): void {
	const most = settings.number("max_concurrent_queries");
	const least = settings.number("min_marks_to_honor_max_concurrent_queries");
	const { queryId, hasBegun } = context;
	if (most === 0 || least === 0 || marks < least || !hasBegun || queryId === "" || ids.has(queryId)) return;
	if (ids.size >= most) {
		throw new DbError("TOO_MANY_SIMULTANEOUS_QUERIES", `Too many simultaneous queries for table ${name}. Maximum is: ${most}`);
	}
	context.hold(() => {
		ids.add(queryId);
		return () => ids.delete(queryId);
	});
}

/** Throws if a query reads more partitions than it may. */
export function checkPartitions({ parts }: Selection, { settings: storage }: PartSchema, settings: Settings): void {
	const name = "max_partitions_to_read";
	const most = settings.isChanged(name) ? settings.number(name) : storage.number(name);
	const count = new Set(parts.map(({ part }) => part.name.partition)).size;
	if (most > 0 && count > most) throw new DbError("TOO_MANY_PARTITIONS", `Too many partitions to read. Current ${count}, max ${most}`);
}
