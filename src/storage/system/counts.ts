import { encodeUtf8 } from "../../common/bstr.ts";
import type { ErrorCount, ProfileEvent } from "../../common/counters.ts";
import { currentMetrics, profileEvents } from "../../common/event-names.ts";
import { nodeModule } from "../../common/node.ts";
import { settingInfo } from "../../common/settings.ts";
import { REVISION, VERSION } from "../../common/version.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { DataPart } from "../mergetree/part.ts";
import { allTables, mergeTrees } from "./catalog-items.ts";
import { type Measure, type MeasureName, Measures, machine } from "./machine.ts";
import { measureTexts } from "./measure-texts.ts";
import { defineTable } from "./system-table.ts";

/** Tables with numbers: what has happened, what is there now, and what went wrong. */

interface NumberItem {
	readonly name: string;
	readonly value: number;
	readonly description: string;
}

const obsoleteSetting = "Some obsolete setting is changed. Check 'select * from system.settings where changed' and read the changelog.";

function events({ engine, settings }: QueryContext): NumberItem[] {
	const names = Object.keys(profileEvents) as ProfileEvent[];
	const all = names.map((name) => ({ name, value: engine.counters.get(name), description: encodeUtf8(profileEvents[name]) }));
	return settings.bool("system_events_show_zero_values") ? all : all.filter(({ value }) => value !== 0);
}

type Metric = keyof typeof currentMetrics;

/** The metrics that the engine has something for; the others are 0. */
function metricValues(context: QueryContext): Partial<Record<Metric, number>> {
	const { engine } = context;
	const parts: DataPart[] = [];
	const works = { merges: 0, mutations: 0, memory: 0 };
	const threads = new Set([1]);
	for (const { store, maintenance } of mergeTrees(context, allTables(context), true)) {
		parts.push(...store.parts.active, ...store.parts.outdated);
		for (const { isMutation, progress } of maintenance.works) {
			works[isMutation ? "mutations" : "merges"]++;
			works.memory += progress.memory;
			threads.add(progress.thread);
		}
	}
	const count = (condition: (part: DataPart) => boolean): number => parts.filter(condition).length;
	const active = count(({ state }) => state === "active");
	return {
		Query: engine.queries.size,
		Merge: works.merges,
		PartMutation: works.mutations,
		BackgroundMergesAndMutationsPoolTask: works.merges + works.mutations,
		PartsActive: active,
		PartsCommitted: active,
		PartsOutdated: parts.length - active,
		PartsWide: count(({ isCompact }) => !isCompact),
		PartsCompact: count(({ isCompact }) => isCompact),
		Revision: REVISION,
		VersionInteger: VERSION.split(".").reduce((number, part) => number * 1000 + Number(part), 0),
		MemoryAmount: nodeModule("node:os")?.totalmem() ?? 0,
		GlobalThread: 1 + engine.merges.threads,
		GlobalThreadActive: threads.size,
		MemoryTracking: memoryInUse() + engine.merges.memory,
		MergesMutationsMemoryTracking: works.memory,
		...Object.fromEntries(engine.connections),
		...Object.fromEntries(engine.temporary?.counts ?? []),
	};
}

/** Bytes of all objects and buffers; 0 where nobody tells it. */
function memoryInUse(): number {
	const { process } = globalThis as { process?: NodeJS.Process };
	const usage = process?.memoryUsage?.();
	return usage ? usage.heapUsed + usage.external : 0;
}

function metrics(context: QueryContext): NumberItem[] {
	const values = metricValues(context);
	return Object.entries(currentMetrics).map(([name, description]) => ({ name, value: values[name as Metric] ?? 0, description }));
}

/** Caches and queues of Proton that we do not have. */
const notThere: readonly MeasureName[] = [
	"CompiledExpressionCacheBytes",
	"CompiledExpressionCacheCount",
	"FilesystemCacheBytes",
	"FilesystemCacheFiles",
	"HashTableStatsCacheEntries",
	"HashTableStatsCacheHits",
	"HashTableStatsCacheMisses",
	"MMapCacheCells",
	"MarkCacheBytes",
	"MarkCacheFiles",
	"ReplicasMaxAbsoluteDelay",
	"ReplicasMaxInsertsInQueue",
	"ReplicasMaxMergesInQueue",
	"ReplicasMaxQueueSize",
	"ReplicasMaxRelativeDelay",
	"ReplicasSumInsertsInQueue",
	"ReplicasSumMergesInQueue",
	"ReplicasSumQueueSize",
	"UncompressedCacheBytes",
	"UncompressedCacheCells",
];

/** Numbers about tables and, where the platform tells them, about the process and its machine. */
function measures(context: QueryContext): Measure[] {
	const { engine, catalog } = context;
	const databases = [...catalog.databases()];
	let [parts, rows, bytes, most] = [0, 0, 0, 0];
	for (const { store } of mergeTrees(context, allTables(context))) {
		parts += store.parts.active.length;
		rows += store.parts.rows;
		bytes += store.parts.bytes;
		for (const partition of store.parts.byPartition().values()) most = Math.max(most, partition.length);
	}
	const found = new Measures();
	const tables = databases.reduce((total, database) => total + [...database.tableNames()].length, 0);
	found.add("NumberOfDatabases", databases.length);
	found.add("NumberOfTables", tables);
	found.add("TotalPartsOfMergeTreeTables", parts);
	found.add("TotalRowsOfMergeTreeTables", rows);
	found.add("TotalBytesOfMergeTreeTables", bytes);
	found.add("MaxPartCountForPartition", most);
	found.add("Uptime", (Date.now() - engine.startTime) / 1000);
	const [free, capacity] = [engine.files.free(), engine.files.capacity()];
	found.add("DiskAvailable_", free, "default");
	found.add("DiskUnreserved_", free, "default");
	found.add("DiskTotal_", capacity, "default");
	found.add("DiskUsed_", capacity - free, "default");
	for (const name of notThere) found.add(name, 0);
	addVolume(found, engine.files.root);
	found.add("MemoryTracker.Amount", memoryInUse());
	return [...found.list, ...machine.measures()];
}

/** Where the folders of a server are; ours are all below the folder of the data. */
const folders = ["Main", "Metastore", "Datastore", "Checkpoint", "Logs"];

/** How full the volume with the data is. */
function addVolume(found: Measures, root: string | undefined): void {
	const volume = root === undefined ? undefined : nodeModule("node:fs")?.statfsSync(root);
	if (!volume) return;
	const { bsize, blocks, bavail, files, ffree } = volume;
	const values = {
		TotalBytes: blocks * bsize,
		AvailableBytes: bavail * bsize,
		UsedBytes: (blocks - bavail) * bsize,
		TotalINodes: files,
		AvailableINodes: ffree,
		UsedINodes: files - ffree,
	};
	for (const folder of folders) {
		for (const [what, value] of Object.entries(values)) {
			found.list.push({
				name: `Filesystem${folder}Path${what}`,
				value,
				description: measureTexts[`FilesystemPath${what as keyof typeof values}`],
			});
		}
	}
}

export const countTables = [
	defineTable<NumberItem>({
		name: "events",
		columns: {
			event: ["string", (item) => item.name],
			value: ["uint64", (item) => item.value],
			description: ["string", (item) => item.description],
		},
		items: events,
	}),
	defineTable<NumberItem>({
		name: "metrics",
		columns: {
			metric: ["string", (item) => item.name],
			value: ["int64", (item) => item.value],
			description: ["string", (item) => item.description],
		},
		items: metrics,
	}),
	defineTable<Measure>({
		name: "asynchronous_metrics",
		columns: {
			metric: ["string", (item) => item.name],
			value: ["float64", (item) => item.value],
			description: ["string", (item) => item.description],
		},
		items: (context) => measures(context).sort((a, b) => (a.name < b.name ? -1 : 1)),
	}),
	defineTable<ErrorCount>({
		name: "errors",
		columns: {
			name: ["string", (error) => error.name],
			code: ["int32", (error) => error.code],
			value: ["uint64", (error) => error.count],
			last_error_time: ["datetime", (error) => error.lastTime],
			last_error_message: ["string", (error) => error.lastMessage],
			last_error_trace: ["array(uint64)"],
			remote: ["uint8"],
		},
		items: ({ engine }) => engine.errors.list(),
	}),
	defineTable<string>({
		name: "warnings",
		columns: {
			message: ["string", (message) => message],
		},
		items: ({ settings }) => {
			const changed = Array.from(settings.changes().keys(), settingInfo);
			return changed.some((setting) => setting?.description.startsWith("Obsolete setting")) ? [obsoleteSetting] : [];
		},
	}),
];
