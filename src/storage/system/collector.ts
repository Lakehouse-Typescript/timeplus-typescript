import { toDbError } from "../../common/errors.ts";
import type { DictionaryEntry } from "../../dictionaries/loader.ts";
import type { Engine } from "../../interpreter/context.ts";
import { pipelineCounts, pipelineText } from "../../processors/pipeline-counts.ts";
import type { SourceFacts } from "../../processors/streaming-source.ts";
import { viewQueryId } from "../../streaming/checkpoints/index.ts";
import { noTraffic, type Traffic } from "../activity.ts";
import { ExternalStream } from "../external/stream.ts";
import { ExternalTable } from "../external/table.ts";
import { MaterializedViewTable } from "../matview/table.ts";
import { StreamTable } from "../stream/table.ts";
import { nameOf, type Table, type TableId } from "../table.ts";
import { logIdentity, logStates, type ObjectState } from "./introspection.ts";

/** Sequence numbers can be -1, which the logs cannot hold. */
const positive = (value: number): number => Math.max(0, value);

function* statesOfStream({
	shards,
	totalBytes,
}: {
	readonly shards: StreamTable["shards"];
	readonly totalBytes: number;
}): Iterable<ObjectState> {
	const running = shards.filter(({ isStopped }) => !isStopped);
	yield { dimension: "log_store", name: "disk_size", value: running.reduce((sum, { log }) => sum + log.size, 0), text: "stream" };
	yield { dimension: "historical_store", name: "disk_size", value: totalBytes, text: "stream" };
	for (const { shard, committedSn } of running) yield { dimension: `${shard}`, name: "applied_sn", value: positive(committedSn) };
	for (const { shard, log } of running) yield { dimension: `${shard}`, name: "committed_sn", value: positive(log.committedSn) };
}

function* statesOfSource({ description: dimension, processed, processedTime, saved, available }: SourceFacts): Iterable<ObjectState> {
	if (available.start >= 0) yield { dimension, name: "start_sn", value: available.start };
	// Without new rows a query is not behind, so that it counts as if it had read the first record.
	if (processed.end > 0) yield { dimension, name: "processed_sn", value: processed.end };
	else yield { dimension, name: "processed_sn", value: positive(available.start), text: `${processed.end}` };
	const end = Math.max(available.end, processed.end);
	if (end >= 0) yield { dimension, name: "end_sn", value: end };
	if (processedTime > 0) yield { dimension, name: "processed_record_ts", value: processedTime };
	if (saved >= 0) yield { dimension, name: "ckpt_sn", value: saved };
}

function* statesOfView({ id, pipeline }: MaterializedViewTable, { checkpoints, queries }: Engine): Iterable<ObjectState> {
	const dimension = "materialized_view";
	const { status, error, errorTime, retries, checkpoint, sources } = pipeline.facts;
	yield { dimension, name: "status", text: status };
	yield { dimension, name: "last_error_message", value: errorTime, text: error?.display() ?? "" };
	yield { dimension, name: "recover_times", value: retries };
	yield { dimension, name: "checkpoint_storage_size", value: checkpoints.storageSize(viewQueryId(id)) };
	if (checkpoint) {
		yield { dimension, name: "last_checkpoint_bytes", value: checkpoint.size };
		yield { dimension, name: "last_checkpoint_elapsed_ms", value: checkpoint.duration };
	}
	const query = queries.get(viewQueryId(id));
	const counts = query && pipelineCounts(query);
	if (counts) yield { dimension, name: "pipeline", text: pipelineText(counts) };
	for (const source of sources) yield* statesOfSource(source);
}

function* statesOfDictionary({ dictionary, loadingStart, lastSuccess, loadingDuration, error }: DictionaryEntry): Iterable<ObjectState> {
	if (!dictionary) return;
	const dimension = "dict";
	const numbers = {
		bytes_allocated: dictionary.bytesAllocated,
		hierarchical_index_bytes_allocated: dictionary.hierarchicalIndexBytes,
		query_count: dictionary.queries,
		hit_rate_pct: dictionary.hitRate * 100,
		found_rate_pct: dictionary.foundRate * 100,
		element_count: dictionary.elementCount,
		load_factor_pct: dictionary.loadFactor * 100,
		loading_start_time: loadingStart,
		last_successful_update_time: lastSuccess,
		loading_duration_ms: loadingDuration,
		// No layout keeps its rows on a disk.
		disk_size: 0,
	};
	for (const [name, value] of Object.entries(numbers)) yield { dimension, name, value: Math.trunc(value) };
	const failure = error ?? dictionary.lastError;
	if (failure) yield { dimension, name: "last_exception", text: failure.display() };
}

const difference = (now: Traffic, before: Traffic): Traffic => ({
	readRows: now.readRows - before.readRows,
	readBytes: now.readBytes - before.readBytes,
	writtenRows: now.writtenRows - before.writtenRows,
	writtenBytes: now.writtenBytes - before.writtenBytes,
});

const NO_UUID = "00000000-0000-0000-0000-000000000000";

/** What was known of the activity of a table the last time. */
interface Known {
	readonly time: number;
	readonly all: Traffic;
	readonly direct: Traffic;
}

const hiddenDatabases: ReadonlySet<string> = new Set(["information_schema", "INFORMATION_SCHEMA"]);

/** Writes down from time to time how the streams, views and dictionaries of a server are, and how many rows went into and out of tables. */
export class Collector {
	readonly #engine: Engine;
	readonly #known = new WeakMap<Table, Known>();
	readonly #failures = new WeakMap<Table, { readonly readFailed: number; readonly writtenFailed: number }>();
	readonly #stops = new Map<string, () => void>();

	constructor(engine: Engine) {
		this.#engine = engine;
	}

	/** Collects every so many milliseconds; what has no number is left out. */
	start({ states, traffic }: { readonly states?: number | undefined; readonly traffic?: number | undefined }): void {
		if (states) this.#repeat("states of tables", states, () => this.collectStates());
		if (traffic) this.#repeat("traffic of tables", traffic, () => this.collectTraffic());
	}

	stop(): void {
		for (const stop of this.#stops.values()) stop();
		this.#stops.clear();
	}

	#repeat(name: string, milliseconds: number, work: () => void): void {
		const next = (): void => {
			this.#repeat(name, milliseconds, work);
			work();
		};
		this.#stops.set(name, this.#engine.background.schedule(next, milliseconds, name));
	}

	*#tables(): Iterable<Table> {
		for (const database of this.#engine.catalog.databases()) {
			if (hiddenDatabases.has(database.name) || database.engine !== "Atomic") continue;
			for (const name of database.tableNames()) {
				const table = database.table(name);
				if (table) yield table;
			}
		}
	}

	/** One table that cannot tell must not hide the others. */
	#try(id: TableId, work: () => void): void {
		try {
			work();
		} catch (error) {
			this.#engine.log("error", "SystemLog", `Skipped ${nameOf(id)}: ${toDbError(error).display()}`);
		}
	}

	/** Adds rows to `system.introspection_state_log`. */
	collectStates(): void {
		const engine = this.#engine;
		const add = ({ database, name, uuid }: TableId, states: Iterable<ObjectState>): void =>
			logStates(engine, { database, name, uuid: uuid ?? NO_UUID }, states);
		const addStream = (stream: StreamTable): void =>
			add(stream.id, statesOfStream({ shards: stream.shards, totalBytes: stream.totalBytes() }));
		for (const table of this.#tables()) {
			this.#try(table.id, () => {
				if (table instanceof StreamTable) addStream(table);
				else if (table instanceof MaterializedViewTable) {
					add(table.id, statesOfView(table, engine));
					if (table.inner) addStream(table.inner);
				} else if (table instanceof ExternalStream) {
					const { readFailed, writtenFailed } = table.traffic;
					const before = this.#failures.get(table) ?? { readFailed: 0, writtenFailed: 0 };
					this.#failures.set(table, { readFailed, writtenFailed });
					add(table.id, [
						{ dimension: "external_stream", name: "read_failed", value: readFailed - before.readFailed },
						{ dimension: "external_stream", name: "written_failed", value: writtenFailed - before.writtenFailed },
					]);
				}
			});
		}
		for (const entry of engine.dictionaries.entries) this.#try(entry.id, () => add(entry.id, statesOfDictionary(entry)));
	}

	/** The rows and bytes since the last time. */
	#since(table: Table, now: number): Known {
		const { activity } = table;
		if (!activity) return { time: 0, all: noTraffic(), direct: noTraffic() };
		const { since, all, direct = all } = activity;
		const before = this.#known.get(table) ?? { time: since, all: noTraffic(), direct: noTraffic() };
		this.#known.set(table, { time: now, all: { ...all }, direct: { ...direct } });
		return { time: Math.max(0, now - before.time), all: difference(all, before.all), direct: difference(direct, before.direct) };
	}

	/** Adds rows to `system.stream_metric_log`. Streams have a second one for what came from outside or went there. */
	collectTraffic(): void {
		const engine = this.#engine;
		const now = Date.now();
		const add = ({ id, engine: type }: Table, elapsed: number, traffic: Traffic, isOutside: boolean): void => {
			const { database, name, uuid = NO_UUID } = id;
			engine.addToLog?.("stream_metric_log", {
				...logIdentity(engine, { database, name, uuid }, now),
				elapsed_ms: BigInt(elapsed),
				type,
				read_bytes: BigInt(traffic.readBytes),
				read_rows: BigInt(traffic.readRows),
				written_bytes: BigInt(traffic.writtenBytes),
				written_rows: BigInt(traffic.writtenRows),
				external_ingress: isOutside,
			});
		};
		for (const table of this.#tables()) {
			if (table.id.database === "system") continue;
			this.#try(table.id, () => {
				const { time, all, direct } = this.#since(table, now);
				add(table, time, all, table instanceof ExternalStream || table instanceof ExternalTable);
				if (table instanceof StreamTable) add(table, time, direct, true);
				else if (table instanceof MaterializedViewTable && table.inner) {
					const inner = this.#since(table.inner, now);
					add(table.inner, inner.time, inner.all, false);
					add(table, time, inner.direct, true);
				}
			});
		}
	}
}
