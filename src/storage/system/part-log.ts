import type { EventCounters } from "../../common/counters.ts";
import { NO_UUID } from "../../common/uuid.ts";
import { fullHostName } from "../../functions/misc/server.ts";
import { type Engine, now } from "../../interpreter/context.ts";
import { parseValue } from "../../interpreter/convert-value.ts";
import { types } from "../../types/index.ts";
import type { PartEvent } from "../mergetree/part-log.ts";
import { fullPath } from "./catalog-items.ts";
import { type LogRow, SystemLog } from "./system-log.ts";

const flushInterval = 7500;

/** Values of the enums of the table. */
const eventTypes: Readonly<Record<PartEvent["type"], number>> = {
	new: 1,
	merge: 2,
	remove: 4,
	mutate: 5,
	move: 6,
	merge_start: 7,
	mutate_start: 8,
};
const reasons: Readonly<Record<PartEvent["reason"], number>> = { not_a_merge: 1, regular: 2, ttl_delete: 3, ttl_recompress: 4 };
const algorithms = { undecided: 0, vertical: 1, horizontal: 2 } as const;

function rowOf(
	{ type, id: table, name, part, sources, milliseconds, reason, queryId = "", progress, error }: PartEvent,
	engine: Engine,
): LogRow {
	const time = now() / 1000n;
	const seconds = Number(time / 1000000n);
	const isMerge = type === "merge" || type === "merge_start";
	const isGone = type === "remove";
	const place = isGone ? undefined : (part ?? sources[0]);
	return {
		hostname: fullHostName(engine.services.server ?? {}),
		query_id: queryId,
		event_type: eventTypes[type],
		merge_reason: isMerge ? reasons[reason] : reasons.not_a_merge,
		merge_algorithm: isMerge ? algorithms[progress?.algorithm ?? "undecided"] : algorithms.undecided,
		event_date: Math.floor(seconds / 86400),
		event_time: seconds,
		event_time_microseconds: time,
		duration_ms: BigInt(milliseconds),
		database: table.database,
		table: table.name,
		table_uuid: parseValue(table.uuid ?? NO_UUID, types.uuid),
		part_name: name.toString(),
		partition_id: name.partition,
		partition: (part ?? sources[0])?.partitionText ?? "",
		part_type: part?.type ?? "Unknown",
		disk_name: place ? engine.disks.diskOf(place.files).name : "",
		part_storage_type: place ? engine.disks.diskOf(place.files).storageType : "",
		path_on_disk: part && !isGone ? `${fullPath(part.files, part.path)}/` : "",
		rows: BigInt(progress?.rowsWritten ?? part?.rows ?? 0),
		size_in_bytes: BigInt(part?.bytes ?? 0),
		merged_from: sources.map((source) => source.name.toString()),
		bytes_uncompressed: BigInt(progress?.bytesWritten ?? 0),
		read_rows: BigInt(progress?.rowsRead ?? 0),
		read_bytes: BigInt(progress?.bytesRead ?? 0),
		error: error?.code ?? 0,
		exception: error?.message ?? "",
	};
}

/** Counts for `system.events` what a part has cost. */
export function countPart({ type, part, milliseconds, progress }: PartEvent, counters: EventCounters): void {
	if (!part) return;
	if (type === "new") {
		counters.add(`Inserted${part.type}Parts`);
		counters.add("MergeTreeDataWriterBlocks");
		counters.add("MergeTreeDataWriterRows", part.rows);
		counters.add("MergeTreeDataWriterCompressedBytes", part.bytes);
	} else if (type === "merge" || type === "mutate") {
		if (type === "merge") counters.add(`MergedInto${part.type}Parts`);
		counters.add("Merge");
		counters.add("MergedRows", progress?.rowsRead ?? 0);
		counters.add("MergedUncompressedBytes", progress?.bytesRead ?? 0);
		counters.add("MergesTimeMilliseconds", milliseconds);
	}
}

/** Collects what happens to the parts of tables, and writes it into `system.part_log` from time to time. */
export class PartLog extends SystemLog {
	readonly #engine: Engine;

	constructor(engine: Engine) {
		super(engine, "part_log", flushInterval);
		this.#engine = engine;
	}

	record(event: PartEvent): void {
		// Otherwise writing the log would have to be logged too.
		if (event.id.database !== "system") this.add(rowOf(event, this.#engine));
	}
}
