import type { Value } from "../../columns/index.ts";
import type { EventCounters } from "../../common/counters.ts";
import { NO_UUID } from "../../common/uuid.ts";
import { fullHostName } from "../../functions/misc/server.ts";
import { type Engine, now, QueryContext, Session } from "../../interpreter/context.ts";
import { parseValue } from "../../interpreter/convert-value.ts";
import { TableWriter } from "../../interpreter/table-writer.ts";
import { Chunk } from "../../processors/chunk.ts";
import { types } from "../../types/index.ts";
import type { PartEvent } from "../mergetree/part-log.ts";
import type { Table } from "../table.ts";
import { fullPath } from "./catalog-items.ts";
import { makeSystemTable } from "./stored.ts";

const id = { database: "system", name: "part_log" };
const flushInterval = 7500;

/** Values of the enums of the table. */
const eventTypes: Readonly<Record<PartEvent["type"], number>> = {
	new: 1,
	merge: 2,
	remove: 4,
	mutate: 5,
	merge_start: 7,
	mutate_start: 8,
};
const reasons: Readonly<Record<PartEvent["reason"], number>> = { not_a_merge: 1, regular: 2, ttl_delete: 3, ttl_recompress: 4 };
const algorithms = { undecided: 0, vertical: 1, horizontal: 2 } as const;

type Row = Record<string, Value>;

function rowOf(
	{ type, id: table, name, part, sources, milliseconds, reason, queryId = "", progress, error }: PartEvent,
	engine: Engine,
): Row {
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
		disk_name: place ? "default" : "",
		part_storage_type: place ? "local" : "",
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
export class PartLog {
	readonly #engine: Engine;
	#rows: Row[] = [];
	#isScheduled = false;
	/** The flush that runs, so that there is one at a time. */
	#flushing: Promise<void> = Promise.resolve();

	constructor(engine: Engine) {
		this.#engine = engine;
	}

	get hasRows(): boolean {
		return this.#rows.length > 0;
	}

	add(event: PartEvent): void {
		// Otherwise writing the log would have to be logged too.
		if (event.id.database === id.database) return;
		this.#rows.push(rowOf(event, this.#engine));
		if (this.#isScheduled) return;
		this.#isScheduled = true;
		this.#engine.background.schedule(
			async () => {
				this.#isScheduled = false;
				await this.flush();
			},
			flushInterval,
			"PartLog",
		);
	}

	flush(): Promise<void> {
		const work = this.#flushing.then(() => this.#flush());
		this.#flushing = work.catch(() => {});
		return work;
	}

	/** The table, which is made again if somebody has dropped it. */
	#table(): Table {
		const { catalog } = this.#engine;
		const found = catalog.find(id);
		if (found) return found;
		const table = makeSystemTable(id.name, this.#engine);
		catalog.getDatabase(id.database).changes!.add(table);
		return table;
	}

	async #flush(): Promise<void> {
		const table = this.#table();
		const rows = this.#rows;
		if (rows.length === 0) return;
		this.#rows = [];
		const context = new QueryContext(new Session(this.#engine), { internal: true });
		const header = table.metadata.columns.ordinary.map(({ name, type }) => ({ name, type }));
		const columns = header.map(({ name, type }) => type.columnOf(rows.map((row) => row[name] ?? type.defaultValue())));
		const writer = await TableWriter.open(table, header, context);
		await writer.write(new Chunk(columns, rows.length));
		await writer.finish();
	}
}
