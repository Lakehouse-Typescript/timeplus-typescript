import type { Column, ColumnVector } from "../../columns/index.ts";
import { ColumnNullable } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import { dayIndex, TimeZone } from "../../common/calendar.ts";
import { DbError } from "../../common/errors.ts";
import type { Settings } from "../../common/settings.ts";
import { randomUuid } from "../../common/uuid.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { aggregationParams } from "../../processors/aggregation-params.ts";
import { Aggregator } from "../../processors/aggregator.ts";
import { distinctTable } from "../../processors/hash-table/choose.ts";
import type { Files } from "../files.ts";
import type { ProjectionDescription, TableMetadata, TtlDescription } from "../table.ts";
import { addComputed, gatherRows, pickColumns, runActions } from "./blocks.ts";
import { type PartCodec, partCodec } from "./codecs.ts";
import { mergeBlock } from "./merge-rows.ts";
import type { MergingRules } from "./merging-rules.ts";
import { MinMaxIndex } from "./minmax.ts";
import type { DataPart } from "./part.ts";
import { projectionPartName } from "./part.ts";
import { PartName } from "./part-name.ts";
import { isCompactSize, isMemorySize, PartOutput } from "./part-output.ts";
import { type PartitionValues, partitionId } from "./partition.ts";
import { optimizeRowOrder } from "./row-order.ts";
import type { PartSchema } from "./schema.ts";
import { sortedRows } from "./sort.ts";
import { PartSparsity } from "./sparse.ts";
import { memorySize } from "./streams.ts";
import { PartTtl, TtlTimes } from "./ttl-info.ts";

/** Rows that belong to one partition. */
export interface PartitionedBlock {
	readonly block: Block;
	readonly partition: PartitionValues;
}

/** Splits rows by the partition key. Partitions come in the order of their first rows. */
export function splitByPartition(block: Block, schema: PartSchema, maxPartitions: number): PartitionedBlock[] {
	if (block.rows === 0) return [];
	const key = schema.metadata.partitionKey;
	if (!key || key.names.length === 0) return [{ block, partition: [] }];
	const computed = runActions(key.actions, block);
	const columns = key.names.map((name) => computed.find(name)!.column.full());
	const table = distinctTable(columns, key.types);
	const numbers = new Uint32Array(block.rows);
	const count = table.insert(columns, block.rows, numbers);
	if (maxPartitions > 0 && count > maxPartitions) {
		throw new DbError(
			"TOO_MANY_PARTS",
			`Too many partitions for single INSERT block (more than ${maxPartitions}). The limit is controlled by 'max_partitions_per_insert_block' setting. Large number of partitions is a common misconception. It will lead to severe negative performance impact, including slow server startup, slow INSERT queries and slow SELECT queries. Recommended total number of partitions for a table is under 1000..10000. Please note, that partitioning is not intended to speed up SELECT queries (ORDER BY key is sufficient to make range queries fast). Partitions are intended for data manipulation (DROP PARTITION, etc).`,
		);
	}
	const partitions = Array.from(table.fresh.subarray(0, count), (row) => columns.map((column) => column.get(row)));
	if (count === 1) return [{ block, partition: partitions[0]! }];
	const starts = new Uint32Array(count + 1);
	for (let row = 0; row < block.rows; row++) starts[numbers[row]! + 1]!++;
	for (let i = 0; i < count; i++) starts[i + 1]! += starts[i]!;
	const rows = new Int32Array(block.rows);
	const next = starts.slice();
	for (let row = 0; row < block.rows; row++) rows[next[numbers[row]!]!++] = row;
	return partitions.map((partition, i) => ({ block: gatherRows(block, rows.subarray(starts[i], starts[i + 1])), partition }));
}

/** The first and the last time in a column with times when rows expire. */
export function addTtlTimes(times: TtlTimes, column: Column, timeZone: string): void {
	const values = secondsOf(column, timeZone);
	for (const value of values) times.addTime(value);
}

/** The times of a column of type `date` or `datetime` in seconds since 1970. */
export function secondsOf(column: Column, timeZone: string): ArrayLike<number> & Iterable<number> {
	const full = column.full();
	if (full instanceof ColumnNullable) throw new DbError("LOGICAL_ERROR", "Unexpected type of result TTL column");
	const { data, kind } = full as ColumnVector;
	if (kind === "u32") return data as Uint32Array;
	const zone = TimeZone.get(timeZone);
	return Float64Array.from(data as Uint16Array, (day) => zone.dayStart(dayIndex(day)));
}

/** Works out when the rows of a new part expire. */
export function ttlOfRows(block: Block, metadata: TableMetadata, timeZone: string): PartTtl {
	const result = new PartTtl();
	const { ttl, columnTtl = new Map<string, TtlDescription>() } = metadata;
	const update = (times: TtlTimes, { actions, column }: TtlDescription, countsForPart: boolean): TtlTimes => {
		addTtlTimes(times, runActions(actions, block).find(column)!.column, timeZone);
		if (countsForPart) result.addPartTimes(times);
		return times;
	};
	if (ttl?.rows) update(result.table, ttl.rows, true);
	for (const one of ttl?.groupBy ?? []) result.group_by.set(one.column, update(new TtlTimes(), one, true));
	for (const one of ttl?.rowsWhere ?? []) result.rows_where.set(one.column, update(new TtlTimes(), one, true));
	for (const [name, one] of columnTtl) result.columns.set(name, update(new TtlTimes(), one, true));
	for (const one of ttl?.recompression ?? []) result.recompression.set(one.column, update(new TtlTimes(), one, false));
	for (const one of ttl?.moves ?? []) result.moves.set(one.column, update(new TtlTimes(), one, false));
	return result;
}

/** When the rows of a new part are to be on another disk. */
function moveTimes(block: Block, { ttl }: TableMetadata, timeZone: string): Map<string, TtlTimes> {
	const result = new Map<string, TtlTimes>();
	for (const { actions, column } of ttl?.moves ?? []) {
		const times = new TtlTimes();
		addTtlTimes(times, runActions(actions, block).find(column)!.column, timeZone);
		result.set(column, times);
	}
	return result;
}

/** What a projection keeps of some rows, not sorted yet. */
export function projectRows(block: Block, projection: ProjectionDescription, settings: Settings): Block {
	const computed = runActions(projection.actions, block);
	const header = Array.from(projection.metadata.columns, ({ name, type }) => ({ name, type }));
	if (projection.kind === "normal") {
		return pickColumns(
			computed,
			header.map(({ name }) => name),
		);
	}
	const aggregator = new Aggregator(computed.header, aggregationParams(settings, projection.keys, projection.aggregates));
	aggregator.add(
		computed.columns.map(({ column }) => column),
		block.rows,
	);
	const chunk = aggregator.block(false);
	return new Block(
		header.map((column, i) => ({ ...column, column: chunk.columns[i]! })),
		chunk.rows,
	);
}

export interface NewPartOptions {
	readonly files: Files;
	/** Chooses a place for the files, by their size in memory and the times of the rows that a `TTL` moves. */
	readonly choose?: ((bytes: number, moves: ReadonlyMap<string, TtlTimes>) => Files) | undefined;
	/** Where parts go that are too small for the disk. Without it all parts get files. */
	readonly memory?: Files | undefined;
	/** Folder of the table. */
	readonly folder: string;
	/** Name of the part's folder, if it is not that of the part. */
	readonly prefix?: string;
	readonly schema: PartSchema;
	readonly context: QueryContext;
	readonly rules: MergingRules;
	readonly blockNumber: number;
	readonly sequences?: Uint8Array | undefined;
	readonly uuid?: string | undefined;
	/** Parts are named after their first and last day. */
	readonly dateColumn?: string | undefined;
	readonly codec?: PartCodec | undefined;
}

const dateNumber = (day: number): string => {
	const date = new Date(day * 86400000);
	return `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, "0")}${String(date.getUTCDate()).padStart(2, "0")}`;
};

/** Sorts rows and says how much they take. */
function arrange(block: Block, schema: PartSchema, indexes: PartSchema["indexes"]): { block: Block; order: Int32Array | undefined } {
	for (const dag of schema.keyActions(indexes)) block = addComputed(dag, block);
	const keys = schema.sortingKey.map(({ name }) => block.find(name)!.column);
	let order = sortedRows(keys, block.rows);
	if (schema.settings.bool("allow_experimental_optimized_row_order")) order = optimizeRowOrder(block, keys, order);
	return { block, order };
}

const sizeOf = (block: Block): number => block.columns.reduce((total, { column }) => total + memorySize(column), 0);

/** Writes rows of one partition as a new part. Gives nothing if no row is left after the rules of the engine have been applied. */
export function writeNewPart({ block, partition }: PartitionedBlock, options: NewPartOptions): DataPart | undefined {
	const { files, memory, folder, schema, context, rules, blockNumber, dateColumn, uuid, sequences, codec } = options;
	const { metadata, settings } = schema;
	const ranges = new MinMaxIndex();
	ranges.update(schema.partitionColumns.map(({ name }) => block.find(name)!.column));
	const id = partitionId(partition, schema.partitionTypes);
	let days: string | undefined;
	if (dateColumn) {
		const range = ranges.ranges[schema.partitionColumns.findIndex(({ name }) => name === dateColumn)]!;
		days = `${dateNumber(range.left as number)}_${dateNumber(range.right as number)}`;
	}
	const name = new PartName(id, blockNumber, blockNumber, 0, 0, days);
	const path = `${folder}/${options.prefix ?? "tmp_insert_"}${name}`;
	const columns: Header = metadata.columns.physical.filter((column) => block.find(column.name)).map(({ name, type }) => ({ name, type }));

	const arranged = arrange(block, schema, schema.indexes);
	let rows = arranged.block;
	let { order } = arranged;
	if (rules.mode !== "ordinary" && context.settings.bool("optimize_on_insert")) {
		if (order) rows = gatherRows(rows, order);
		order = undefined;
		const keys = schema.sortingKey.map((key) => key.name);
		rows = mergeBlock(rows, keys, rules, schema.versionKey(rules.version, schema.indexes));
	}
	const bytes = sizeOf(rows);
	if (bytes === 0) return undefined;

	const inMemory = memory !== undefined && isMemorySize(settings, bytes, rows.rows);
	const filesOnDisk = () => options.choose?.(bytes, moveTimes(rows, metadata, context.engine.timeZone)) ?? files;
	const place = { files: inMemory ? memory : filesOnDisk(), path, name, inMemory };
	return writeRows(rows, { ...place, schema, context, columns, partition, ranges, order, uuid, sequences, codec });
}

/** Where new parts go, and the table that they are for. */
export type PartsTarget = Pick<NewPartOptions, "files" | "choose" | "memory" | "folder" | "prefix" | "schema" | "rules" | "dateColumn">;

let temporaryNumber = 0;

/** Writes the rows of a block, with all physical columns, into new parts: one for each partition. */
export function writePartitions(
	block: Block,
	target: PartsTarget,
	context: QueryContext,
	/** Content of `sn.txt` for the part at `index` of `count`: which records of a log the rows are from. */
	sequences?: (index: number, count: number) => Uint8Array,
): DataPart[] {
	const { schema } = target;
	const partitions = splitByPartition(block, schema, context.settings.number("max_partitions_per_insert_block"));
	const hasUuids = schema.settings.bool("assign_part_uuids");
	const parts = partitions.map((rows, index) =>
		writeNewPart(rows, {
			...target,
			context,
			blockNumber: ++temporaryNumber,
			uuid: hasUuids ? randomUuid() : undefined,
			sequences: sequences?.(index, partitions.length),
		}),
	);
	return parts.filter((part) => part !== undefined);
}

interface RowsOptions extends Pick<NewPartOptions, "files" | "schema" | "context" | "sequences" | "uuid" | "codec"> {
	readonly path: string;
	readonly name: PartName;
	readonly columns: Header;
	readonly partition: PartitionValues;
	readonly ranges: MinMaxIndex;
	readonly inMemory: boolean;
	/** False if no column leaves out default values, whatever is in it. */
	readonly sparse?: boolean | undefined;
	/** The order of the key, if the rows are not sorted. */
	readonly order?: Int32Array | undefined;
}

/** Writes a part from rows of one partition, with columns for all that keys and indexes need. */
export function writeRows(rows: Block, options: RowsOptions): DataPart {
	const { files, path, name, schema, context, columns, partition, ranges, inMemory, order, uuid, sequences } = options;
	const { metadata, settings } = schema;
	const ratio = settings.number("ratio_of_defaults_for_sparse_serialization");
	const sparsity = new PartSparsity(options.sparse === false ? [] : columns, ratio);
	for (const [column, counts] of sparsity.columns) counts.add(rows.find(column)!.column);
	sparsity.choose(ratio);
	files.remove(path);
	const output = new PartOutput({
		files,
		path,
		name,
		schema,
		columns,
		sparsity,
		codec: options.codec ?? partCodec(),
		compact: inMemory || isCompactSize(settings, sizeOf(rows), rows.rows),
		inMemory,
		adaptive: settings.number("index_granularity_bytes") > 0,
		settings: context.settings,
		indexes: schema.indexes,
		partition,
		ranges,
		uuid,
		sync: settings.bool("fsync_after_insert"),
	});
	const ttl = ttlOfRows(rows, metadata, context.engine.timeZone);
	output.write(order ? gatherRows(rows, order) : rows);

	const projections = new Map<string, DataPart>();
	for (const projection of schema.projections) {
		const projected = projectRows(rows, projection, context.settings);
		if (projected.rows === 0) continue;
		const inner = `${path}/${projection.name}.proj`;
		projections.set(projection.name, writeProjection(projected, projection, { ...options, path: inner }));
	}
	return output.finish({ ttl, sequences, projections });
}

/** Sorts rows of a projection and writes them. */
export function writeProjection(
	block: Block,
	projection: ProjectionDescription,
	{ files, path, schema, context }: Pick<NewPartOptions, "files" | "schema" | "context"> & { readonly path: string },
): DataPart {
	const own = schema.projection(projection);
	const { settings } = own;
	const columns = own.metadata.columns.physical.map(({ name, type }) => ({ name, type }));
	const bytes = sizeOf(block);
	const sparsity = new PartSparsity(columns, settings.number("ratio_of_defaults_for_sparse_serialization"));
	for (const [column, counts] of sparsity.columns) counts.add(block.find(column)!.column);
	sparsity.choose(settings.number("ratio_of_defaults_for_sparse_serialization"));
	const { block: rows, order } = arrange(block, own, []);
	files.remove(path);
	const output = new PartOutput({
		files,
		path,
		name: projectionPartName,
		schema: own,
		columns,
		sparsity,
		codec: partCodec(),
		compact: isCompactSize(settings, bytes, rows.rows),
		adaptive: settings.number("index_granularity_bytes") > 0,
		settings: context.settings,
		indexes: [],
	});
	output.write(order ? gatherRows(rows, order) : rows);
	return output.finish();
}
