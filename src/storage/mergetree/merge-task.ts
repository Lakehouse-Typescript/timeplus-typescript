import type { Block, Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { formatNode } from "../../parser/index.ts";
import { KeyFinder } from "../../processors/operators/distinct.ts";
import { types } from "../../types/index.ts";
import type { Files } from "../files.ts";
import { addComputed, filterRows } from "./blocks.ts";
import { type PartCodec, partCodec, readPartCodec } from "./codecs.ts";
import { type MergeOptions, mergeSorted, WrongSign } from "./merge-rows.ts";
import { MinMaxIndex } from "./minmax.ts";
import { type DataPart, projectionPartName } from "./part.ts";
import { newProgress, type PartProgress } from "./part-log.ts";
import { PartName } from "./part-name.ts";
import { isCompactSize, PartOutput } from "./part-output.ts";
import { bytesOf, PartStream } from "./part-stream.ts";
import type { PartSchema } from "./schema.ts";
import { mergeSequences } from "./sequence-info.ts";
import type { StorageSettings } from "./settings.ts";
import { PartSparsity } from "./sparse.ts";
import { knowsAllTtl, TtlTransform } from "./ttl.ts";
import { chooseTtl, PartTtl } from "./ttl-info.ts";
import { ROW_EXISTS } from "./virtuals.ts";

export interface MergeRequest {
	readonly files: Files;
	/** Next to each other and in the order of their blocks. */
	readonly parts: readonly DataPart[];
	readonly schema: PartSchema;
	readonly rules: MergeOptions["rules"];
	readonly context: QueryContext;
	/** Name of the new part, and the folder in which it is written. */
	readonly name: PartName;
	readonly path: string;
	/** Seconds since 1970. */
	readonly time: number;
	/** Rows that have expired are removed. */
	readonly removesExpired: boolean;
	/** Leaves only the first of rows that are the same in these columns. All columns count if there are none. */
	readonly deduplicateBy?: readonly string[] | undefined;
	readonly uuid?: string | undefined;
	/** The part that a projection belongs to. */
	readonly parent?: DataPart | undefined;
	/** Records of the log up to this one need no longer be known. */
	readonly committedSequence?: number | undefined;
	readonly progress: PartProgress;
	/** Called now and then. Gives the thread away, and throws if the merge has to stop. */
	readonly pause: () => void | Promise<void>;
}

/** The name of the part that several ones become. */
export function mergedName(parts: readonly DataPart[]): PartName {
	const names = parts.map(({ name }) => name);
	const [first] = names;
	const last = names.at(-1)!;
	const level = names.reduce((most, name) => Math.max(most, name.level), 0) + 1;
	const mutation = names.reduce((most, name) => Math.max(most, name.mutation), 0);
	let days: string | undefined;
	if (first!.days) {
		const all = names.map((name) => name.days!.split("_"));
		days = `${all.map(([start]) => start!).sort()[0]}_${all
			.map(([, end]) => end!)
			.sort()
			.at(-1)}`;
	}
	return new PartName(first!.partition, first!.minBlock, last.maxBlock, level, mutation, days);
}

const sum = (parts: readonly DataPart[], of: (part: DataPart) => number): number => parts.reduce((all, part) => all + of(part), 0);

/** Columns that decide about the order and about which rows stay. The others can be merged later one by one. */
function mergedFirst({ metadata, indexes }: PartSchema, rules: MergeRequest["rules"]): Set<string> {
	const names = new Set(metadata.sortingKey?.actions.requiredNames);
	for (const { description } of indexes) for (const name of description.actions.requiredNames) names.add(name);
	const { sign, version } = rules.mode === "aggregating" ? {} : rules;
	if (sign) names.add(sign);
	if (version && rules.mode === "replacing") names.add(version);
	return names;
}

/** Whether Proton merges the key first and all other columns after that. Its granules are then blocks of rows. */
function mergesVertically(request: MergeRequest, columns: Header, compact: boolean, expires: boolean): boolean {
	const { parts, schema, rules, deduplicateBy } = request;
	const { settings } = schema;
	if (deduplicateBy || expires || compact || rules.mode === "aggregating" || !settings.bool("enable_vertical_merge_algorithm"))
		return false;
	if (!settings.bool("allow_vertical_merges_from_compact_to_wide_parts") && parts.some((part) => part.isCompact)) return false;
	const first = mergedFirst(schema, rules);
	const others = columns.filter(({ name }) => !first.has(name)).length;
	return (
		others >= settings.number("vertical_merge_algorithm_min_columns_to_activate") &&
		sum(parts, (part) => part.rows) >= settings.number("vertical_merge_algorithm_min_rows_to_activate") &&
		sum(parts, (part) => part.totalSize.uncompressed) >= settings.number("vertical_merge_algorithm_min_bytes_to_activate") &&
		parts.length <= 127
	);
}

/** The codec for a part, which may be another one after some time. */
export function codecForPart({ metadata }: PartSchema, ttl: PartTtl, now: number): PartCodec {
	const description = chooseTtl(metadata.ttl?.recompression ?? [], ttl.recompression, now, true);
	return description?.codec ? readPartCodec(formatNode(description.codec)) : partCodec();
}

/** Whether a new part that is made of others has to survive a crash of the machine. The bytes are those on the disk. */
export function syncsMerged(settings: StorageSettings, rows: number, bytes: number): boolean {
	const leastRows = settings.number("min_rows_to_fsync_after_merge");
	const leastBytes = settings.number("min_compressed_bytes_to_fsync_after_merge");
	return (leastRows > 0 && rows >= leastRows) || (leastBytes > 0 && bytes >= leastBytes);
}

/** Writes the rows of several parts into a new one, in the order of the key. */
export async function mergeParts(request: MergeRequest): Promise<DataPart> {
	const { files, parts, schema, context, name, path, time, parent, uuid, progress, pause } = request;
	const { metadata, settings } = schema;
	const columns: Header = metadata.columns.physical.map((column) => ({ name: column.name, type: column.type }));
	const all = sum(parts, (part) => part.rows);
	const size = sum(parts, (part) => part.totalSize.uncompressed);
	const stored = sum(parts, (part) => part.totalSize.compressed);
	const compact = parts.every((part) => part.isCompact) && isCompactSize(settings, size, all);

	const known = new PartTtl();
	const ratio = settings.number("ratio_of_defaults_for_sparse_serialization");
	const sparsity = new PartSparsity(columns, ratio);
	let force = false;
	for (const part of parts) {
		known.merge(part.content.ttl);
		sparsity.merge(part.content.sparsity);
		force ||= !parent && (metadata.ttl !== undefined || (metadata.columnTtl?.size ?? 0) > 0) && !knowsAllTtl(metadata, part);
	}
	sparsity.choose(ratio);
	const expires = request.removesExpired && (force || (known.min !== 0 && known.min <= time));
	const vertical = mergesVertically(request, columns, compact, expires);
	if (!parent) progress.algorithm = vertical ? "vertical" : "horizontal";
	const output = new PartOutput({
		files,
		path,
		name: parent ? projectionPartName : name,
		schema,
		columns,
		sparsity,
		codec: codecForPart(schema, known, time),
		compact,
		adaptive: settings.number("index_granularity_bytes") > 0,
		settings: context.settings,
		indexes: schema.indexes,
		blocksAreGranules: vertical,
		partition: parts[0]!.content.partition,
		uuid,
		parent,
		sync: syncsMerged(settings, all, stored),
	});

	const written = new PartSparsity(columns, ratio);
	const keyActions = schema.keyActions();
	/** Bytes of the last block that was written. */
	let merged = 0;
	const write = (block: Block): void => {
		if (block.rows === 0) return;
		const bytes = bytesOf(block);
		progress.rowsWritten += block.rows;
		progress.bytesWritten += bytes;
		progress.memory += bytes - merged;
		merged = bytes;
		for (const [column, counts] of written.columns) counts.add(block.find(column)!.column);
		output.write(keyActions.reduce((all, actions) => addComputed(actions, all), block));
	};

	const missing = columns.filter(({ name }) => !metadata.columns.get(name)?.defaultExpression && parts.every((part) => !part.column(name)));
	const expired = new Set(missing.map((column) => column.name));
	let ttl = known;
	const rows = mergedRows(request, columns, vertical);
	if (expires) {
		let transform: TtlTransform | undefined;
		for await (const block of rows) {
			transform ??= new TtlTransform({ metadata, header: block.header, context, known, now: time, force, compact });
			if (transform.dropsAll) break;
			const left = transform.run(block);
			if (left) write(left);
			await pause();
		}
		transform ??= new TtlTransform({ metadata, header: columns, context, known, now: time, force, compact });
		const last = transform.run();
		if (last) write(last);
		ttl = transform.finish();
		for (const column of transform.expired) expired.add(column);
	} else {
		for await (const block of rows) {
			write(block);
			await pause();
		}
	}

	const ranges = new MinMaxIndex();
	for (const part of parts) if (part.rows > 0) ranges.merge(part.content.ranges);
	const projections = new Map<string, DataPart>();
	for (const projection of parent ? [] : schema.projections) {
		const inner = parts.map((part) => part.content.projections.get(projection.name));
		if (!inner.every((part) => part !== undefined)) continue;
		const merged = await mergeParts({
			...request,
			parts: inner,
			schema: schema.projection(projection),
			rules: { mode: projection.kind === "aggregate" ? "aggregating" : "ordinary" },
			path: `${path}/${projection.name}.proj`,
			parent: inner[0]!,
			progress: newProgress(),
			uuid: undefined,
		});
		projections.set(projection.name, merged);
	}
	const sequences = mergeSequences(
		parts.map((part) => part.content.sequences),
		request.committedSequence ?? -1,
		context.settings.number("max_idempotent_ids"),
	);
	return output.finish({ ttl, sequences, projections, expired, sparsity: written, ranges });
}

/** The rows of parts in the order of the key, after the rules of the table for rows with the same key. */
async function* mergedRows(request: MergeRequest, columns: Header, vertical: boolean): AsyncGenerator<Block, void> {
	const { parts, schema, rules, context, deduplicateBy, progress } = request;
	const { metadata, settings } = schema;
	const { sortingKey } = metadata;
	const plan = {
		context,
		columns: metadata.columns,
		names: columns.map(({ name }) => name),
		virtuals: new Map([[ROW_EXISTS, types.uint8]]),
		filters: [],
		keep: new Set<string>(),
		withDeleted: false,
		sampleFactor: 1,
		shard: 0,
		maxRows: 1,
		maxBytes: 0,
		startsSmall: false,
		reversed: false,
	};
	const streams = parts.map((part, index) => {
		const { granules } = part.granularity;
		let held = 0;
		const onRead = (rows: number, bytes: number): void => {
			progress.rowsRead += rows;
			progress.bytesRead += bytes;
			// The block before this one is done with.
			progress.memory += bytes - held;
			held = bytes;
		};
		return new PartStream({ part, index, ranges: granules > 0 ? [{ begin: 0, end: granules }] : [] }, { ...plan, onRead });
	});
	const take = (stream: PartStream): Block | undefined | Promise<Block | undefined> => {
		for (;;) {
			const block = stream.next();
			if (block instanceof Promise) return block.then((late) => (late && late.rows > 0 ? withKeys(late) : late && take(stream)));
			// Nothing is left of these rows: they were deleted.
			if (block?.rows !== 0) return block && withKeys(block);
		}
	};
	const withKeys = (block: Block): Block => (sortingKey ? addComputed(sortingKey.actions, block) : block);
	const inputs = streams.map((stream) => ({ next: () => take(stream) }));
	for (const part of parts) part.readers++;
	try {
		const names = new Set(columns.map(({ name }) => name));
		const extra = sortingKey ? sortingKey.names.map((name, i) => ({ name, type: sortingKey.types[i]! })) : [];
		const header = [...columns, ...extra.filter(({ name }) => !names.has(name))];
		const options: MergeOptions = {
			header,
			keys: sortingKey?.names ?? [],
			rules,
			maxRows: settings.number("merge_max_block_size"),
			maxBytes: settings.number("merge_max_block_size_bytes"),
			averageSize: vertical,
			versionKey: schema.versionKey("version" in rules ? rules.version : undefined),
		};
		const unknown = deduplicateBy?.find((name) => !header.some((column) => column.name === name));
		if (unknown !== undefined) {
			const all = header.map(({ name }) => name).join(", ");
			throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Not found column ${unknown} in block. There are only columns: ${all}`);
		}
		const finder = deduplicateBy && new KeyFinder(header, deduplicateBy);
		for await (const block of mergeSorted(inputs, options)) yield finder ? distinctRows(block, finder) : block;
	} catch (error) {
		if (error instanceof WrongSign) error.addMessage("While executing CollapsingSortedTransform: CollapsingMergeTree");
		throw error;
	} finally {
		for (const stream of streams) stream.close();
		for (const part of parts) part.readers--;
	}
}

function distinctRows(block: Block, finder: KeyFinder): Block {
	const fresh = finder.insert(
		block.columns.map(({ column }) => column.full()),
		block.rows,
	);
	if (fresh.length === block.rows) return block;
	const mask = new Uint8Array(block.rows);
	for (const row of fresh) mask[row] = 1;
	return filterRows(block, mask, fresh.length);
}
