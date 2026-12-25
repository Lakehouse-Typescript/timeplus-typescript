import type { Header, NameAndType } from "../../common/block.ts";
import { bytesToString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { ActionsDag } from "../../interpreter/actions.ts";
import { castFunction } from "../../interpreter/cast.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { SeekPoint } from "../../interpreter/rewrite/seek.ts";
import { deltaColumn } from "../../interpreter/rewrite/walk.ts";
import type { Operator } from "../../processors/operator.ts";
import { PipelineModel } from "../../processors/pipeline-model.ts";
import { type PlanOutput, PlanStep } from "../../processors/plan.ts";
import { ExpressionStep, SortingStep, sortingSettings, UnionStep } from "../../processors/steps/index.ts";
import { ChangelogStep } from "../../streaming/changelog.ts";
import { ChangelogConvertStep } from "../../streaming/changelog-convert.ts";
import { ConcatStep, DelayStep, markStep } from "../../streaming/concat.ts";
import { types } from "../../types/index.ts";
import { resolveSubcolumn } from "../../types/subcolumns.ts";
import { type Activity, trafficFor } from "../activity.ts";
import { parseSequenceInfo } from "../mergetree/sequence-info.ts";
import type { MergeTreeTable } from "../mergetree/table.ts";
import { EARLIEST_SN, LATEST_SN } from "../nativelog/entry.ts";
import { nameWithUuid, type ReadRequest, type StorageSemantic, type TableId, type TableMetadata } from "../table.ts";
import type { SchemaHistory } from "./schemas.ts";
import type { StreamShard } from "./shard.ts";
import { LogColumns, StreamSource, type StreamSourceOptions } from "./source.ts";

const eventTime = "_tp_time";

/** What has to be known about a stream to read it. */
export interface StreamToRead {
	readonly id: TableId;
	readonly metadata: TableMetadata;
	readonly semantic: StorageSemantic;
	/** Column that says which of several rows with the same key is the newest. */
	readonly version: string | undefined;
	readonly schemas: SchemaHistory;
	readonly shards: readonly StreamShard[];
	/** Numbers of the shards that the query wants. */
	readonly wanted: readonly number[];
	readonly activity: Activity;
}

export const isKeyed = (semantic: StorageSemantic): boolean => semantic !== "append" && semantic !== "changelog";

/** Reads the log of a shard. */
export class ReadFromLogStep extends PlanStep {
	readonly name = "ReadFromStorageShard";
	readonly #stream: StreamToRead;
	readonly #shard: StreamShard;
	readonly #columns: LogColumns;
	readonly #start: number;
	readonly #processor: StreamSourceOptions["name"];

	constructor(stream: StreamToRead, shard: StreamShard, names: readonly string[], start: number, isShared: boolean) {
		super();
		this.#stream = stream;
		this.#shard = shard;
		this.#columns = new LogColumns(names, stream.metadata.columns);
		this.#start = start;
		this.#processor = isShared ? "StreamingStoreSourceChannel" : "StreamingStoreSource";
		this.description = `Stream(${isShared ? "Shared" : "Dedicated"})`;
	}

	protected override computeOutput(): PlanOutput {
		return { header: this.#columns.header, streaming: true };
	}

	build(_inputs: readonly Operator[], context: QueryContext): Operator {
		const { schemas, activity } = this.#stream;
		return new StreamSource({
			traffic: trafficFor(activity, context),
			name: this.#processor,
			shard: this.#shard,
			schemas,
			columns: this.#columns,
			start: this.#start,
			context,
		});
	}

	override modelPipeline(_inputs: readonly PipelineModel[], { settings }: QueryContext): PipelineModel {
		const { id, wanted } = this.#stream;
		const streams = Math.max(1, Math.ceil(settings.number("min_threads") / wanted.length));
		const description = `stream=${id.database}.${id.name},shard=${this.#shard.shard}`;
		const model = new PipelineModel(this.header).source(this.#processor, 1, this.header, description);
		return streams > 1 ? model.transform("StreamingExpandResize", streams) : model;
	}
}

/**
 * The last record that has rows in the parts, or -1. After a mutation Proton does not know any more which records a part has. A live query
 * then reads them from the log as well, as they were at first. The numbers of blocks and mutations come from one counter, so a part with
 * newer rows, too, has a higher one than its mutation.
 */
function lastSequence({ store }: MergeTreeTable): number {
	let last = -1;
	for (const { name, content } of store.parts.active) {
		if (!content.sequences || name.mutation > name.maxBlock) continue;
		for (const { end } of parseSequenceInfo(bytesToString(content.sequences)).ranges) last = Math.max(last, end);
	}
	return last;
}

const isSameHeader = (a: Header, b: Header): boolean =>
	a.length === b.length && a.every(({ name, type }, i) => name === b[i]!.name && type.equals(b[i]!.type));

/** One point for each shard, if there is one for all. */
export function pointsOfShards(points: readonly SeekPoint[], count: number): readonly SeekPoint[] {
	if (points.length !== 1 && points.length !== count) {
		throw new DbError(
			"BAD_ARGUMENTS",
			"Invalid seek to. 'seek_to' supports to seek to a timestamp or a sequence number for each shard. " +
				"For examples: time based seek_to='-1h', seek_to='-1h,-2h,-3h', seek_to='2020-01-01T01:12:45.123+08:00', " +
				"sequence number based seek_to='earliest', seek_to='1023,23045,689'. Users either specify a common timestamp or sequence number to " +
				"seek to for all shards of a stream or specify a separate timestamp or sequence number separated by ',' to seek to for each " +
				"shard of a stream (if the `shards` setting is used, it needs to match that value). It expected " +
				`${count} timestamps or sequence numbers, but only found ${points.length} was specified`,
		);
	}
	return Array.from({ length: count }, (_, i) => points[i] ?? points[0]!);
}

/** The number of the first record of each shard that a query reads. */
function startsOf(given: readonly SeekPoint[], shards: readonly StreamShard[]): number[] {
	const points = pointsOfShards(given, shards.length);
	return shards.map((shard, i) => {
		const { by, point } = points[i]!;
		return by === "time" ? shard.log.snOfTime(Number(point)) : Number(point);
	});
}

class StreamReading {
	readonly #stream: StreamToRead;
	readonly #request: ReadRequest;
	readonly #streams: number;

	constructor(stream: StreamToRead, request: ReadRequest) {
		this.#stream = stream;
		this.#request = request;
		const { settings } = request.context;
		const most = request.singleStream ? 1 : settings.number("max_threads");
		const backfill = settings.number("backfill_max_threads");
		const streams = Math.max(1, Math.floor(most / stream.wanted.length));
		this.#streams = isKeyed(stream.semantic) ? 1 : backfill > 0 ? Math.min(streams, backfill) : streams;
	}

	/** Reads the parts of a shard; nothing if there are none. */
	#readParts(shard: StreamShard, columns: readonly string[]): PlanStep | undefined {
		const { storage } = shard;
		if (!storage || storage.store.parts.active.length === 0) return undefined;
		const known = new Set(storage.virtuals.map(({ name }) => name));
		const { columns: own } = this.#stream.metadata;
		for (const name of columns) {
			if (known.has(name) || own.has(name) || resolveSubcolumn(own, name)) continue;
			throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Column \`${name}\` not found in table ${nameWithUuid(this.#stream.id)}`);
		}
		return storage.read({ ...this.#request, columns, streams: this.#streams });
	}

	/** Reads the parts of a shard, and after that what came into the log since. */
	#readAll(shard: StreamShard, columns: readonly string[], live: PlanStep): PlanStep {
		const { context, streaming } = this.#request;
		const last = shard.storage ? lastSequence(shard.storage) : -1;
		let step = this.#readParts(shard, columns);
		if (!step) return live;
		if (streaming!.inOrder) {
			const order = [{ name: eventTime, direction: 1 as const, nullsDirection: 1 as const }];
			step = new SortingStep(step, order, 0, sortingSettings(context.settings), "Sorting for backfill");
		}
		const { header } = live;
		if (!isSameHeader(step.header, header)) {
			step = new ExpressionStep(step, ActionsDag.converting(context, step.header, header, "name", castFunction(), types.string));
		}
		const start = markStep(header, { historicalStart: true }, "Historical Data Start");
		const end = markStep(header, { historicalEnd: true, ...(last >= 0 && { sequence: last }) }, "Historical Data End");
		return new ConcatStep(new DelayStep([start, step, end]), live);
	}

	#unite(steps: readonly PlanStep[], mode: string): PlanStep | undefined {
		if (steps.length < 2) return steps[0];
		return new UnionStep([...steps], 0, `${mode}:${this.#stream.wanted.map((shard) => `${shard}(local)`).join(",")}`);
	}

	/** Reads what is in the parts now. */
	history(): PlanStep | undefined {
		const { shards, wanted } = this.#stream;
		const { columns } = this.#request;
		const steps = wanted.map((shard) => this.#readParts(shards[shard]!, columns)).filter((step) => step !== undefined);
		return this.#unite(steps, "Historical");
	}

	/** Reads the log, and the parts before it if the query starts with old rows. */
	live(columns: readonly string[]): PlanStep {
		const { shards, wanted, semantic } = this.#stream;
		const { streaming, context } = this.#request;
		const { seekTo, backfill, inOrder } = streaming!;
		const isLatest = seekTo.length === 1 && seekTo[0]!.text === "";
		const readsParts = backfill && shards[0]!.storage !== undefined && (isKeyed(semantic) || !isLatest);
		const starts = readsParts && isLatest ? shards.map(() => EARLIEST_SN) : startsOf(seekTo, shards);
		const isShared =
			!readsParts &&
			context.settings.string("query_resource_group") === "shared" &&
			context.settings.string("exec_mode") === "normal" &&
			starts.every((start) => start === LATEST_SN);
		const names = columns.length > 0 ? columns : [eventTime];
		const all = readsParts && inOrder && !names.includes(eventTime) ? [...names, eventTime] : names;
		const steps = wanted.map((shard) => {
			const live = new ReadFromLogStep(this.#stream, shards[shard]!, all, starts[shard]!, isShared);
			return readsParts ? this.#readAll(shards[shard]!, all, live) : live;
		});
		return this.#unite(steps, readsParts ? "StreamingConcat" : "Streaming")!;
	}

	/** The same as {@link live}, but as a changelog. */
	changes(): PlanStep {
		const { metadata, semantic, version } = this.#stream;
		const { columns, changes, context } = this.#request;
		const keys = metadata.primaryKey?.actions.requiredNames ?? [];
		const versions = changes!.dropLateRows && version && semantic !== "changelog" ? [version] : [];
		/** All columns of a step if none are wanted. */
		const headerOf = (step: PlanStep, names: readonly string[]): readonly NameAndType[] =>
			names.length === 0 ? step.header : names.map((name) => step.header.find((column) => column.name === name)!);
		switch (semantic) {
			case "changelog":
			case "changelog_kv": {
				const step = this.live([...new Set([...columns, deltaColumn, ...versions])]);
				return new ChangelogStep(step, headerOf(step, columns));
			}
			case "versioned_kv": {
				const wanted = columns.filter((name) => name !== deltaColumn);
				const step = this.live([...new Set([...wanted, ...keys, ...versions])]);
				const header = [...headerOf(step, wanted), { name: deltaColumn, type: types.int8 }];
				const hybrid = context.settings.string("default_hash_table") === "hybrid";
				return new ChangelogConvertStep(step, header, { keys, version: versions[0], lateInsertOverrides: true, hybrid });
			}
			default:
				throw new DbError("NOT_IMPLEMENTED", `Storage semantic '${semantic}' is not supported`);
		}
	}
}

/** Adds the step that reads a stream; none if there are no rows and will not be any. */
export function readStream(stream: StreamToRead, request: ReadRequest): PlanStep | undefined {
	const reading = new StreamReading(stream, request);
	if (!request.streaming) return stream.wanted.length > 0 ? reading.history() : undefined;
	return request.changes ? reading.changes() : reading.live(request.columns);
}
