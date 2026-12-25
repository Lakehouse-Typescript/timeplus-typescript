import { encodeUtf8 } from "../../common/bstr.ts";
import type { ErrorCount, ProfileEvent } from "../../common/counters.ts";
import { currentMetrics, profileEvents } from "../../common/event-names.ts";
import { nodeModule } from "../../common/node.ts";
import { settingInfo } from "../../common/settings.ts";
import { REVISION, VERSION } from "../../common/version.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { DataPart } from "../mergetree/part.ts";
import { allTables, mergeTrees } from "./catalog-items.ts";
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
	const works = { merges: 0, mutations: 0 };
	for (const { store, maintenance } of mergeTrees(context, allTables(context))) {
		parts.push(...store.parts.active, ...store.parts.outdated);
		for (const { isMutation } of maintenance.works) works[isMutation ? "mutations" : "merges"]++;
	}
	const count = (condition: (part: DataPart) => boolean): number => parts.filter(condition).length;
	const clients = [...engine.queries.values()].map(({ session }) => session.client.interface);
	const active = count(({ state }) => state === "active");
	return {
		Query: engine.queries.size,
		Merge: works.merges,
		PartMutation: works.mutations,
		BackgroundMergesAndMutationsPoolTask: works.merges + works.mutations,
		HTTPConnection: clients.filter((client) => client === "http").length,
		TCPConnection: clients.filter((client) => client === "tcp").length,
		PartsActive: active,
		PartsCommitted: active,
		PartsOutdated: parts.length - active,
		PartsWide: count(({ isCompact }) => !isCompact),
		PartsCompact: count(({ isCompact }) => isCompact),
		Revision: REVISION,
		VersionInteger: VERSION.split(".").reduce((number, part) => number * 1000 + Number(part), 0),
		MemoryAmount: nodeModule("node:os")?.totalmem() ?? 0,
		GlobalThread: 1,
		GlobalThreadActive: 1,
	};
}

function metrics(context: QueryContext): NumberItem[] {
	const values = metricValues(context);
	return Object.entries(currentMetrics).map(([name, description]) => ({ name, value: values[name as Metric] ?? 0, description }));
}

/** Numbers about tables and, where the platform tells them, about the process and its machine. */
function measures(context: QueryContext): NumberItem[] {
	const { engine, catalog } = context;
	const databases = [...catalog.databases()];
	let [parts, rows, bytes, most] = [0, 0, 0, 0];
	for (const { store } of mergeTrees(context, allTables(context))) {
		parts += store.parts.active.length;
		rows += store.parts.rows;
		bytes += store.parts.bytes;
		for (const partition of store.parts.byPartition().values()) most = Math.max(most, partition.length);
	}
	const list: NumberItem[] = [];
	const add = (name: string, value: number, description: string): void => {
		list.push({ name, value, description });
	};
	const tables = databases.reduce((total, database) => total + [...database.tableNames()].length, 0);
	add("NumberOfDatabases", databases.length, "Total number of databases on the server.");
	add("NumberOfTables", tables, "Total number of tables summed across the databases on the server.");
	add("TotalPartsOfMergeTreeTables", parts, "Total amount of data parts in all tables of MergeTree family.");
	add("TotalRowsOfMergeTreeTables", rows, "Total amount of rows (records) stored in all tables of MergeTree family.");
	add(
		"TotalBytesOfMergeTreeTables",
		bytes,
		"Total amount of bytes (compressed, including data and indices) stored in all tables of MergeTree family.",
	);
	add("MaxPartCountForPartition", most, "Maximum number of parts per partition across all partitions of all tables of MergeTree family.");
	add("Uptime", (Date.now() - engine.startTime) / 1000, "The server uptime in seconds.");
	add("DiskAvailable_default", engine.files.free(), "Available bytes on the disk (virtual filesystem).");
	add("DiskTotal_default", engine.files.capacity(), "The total size in bytes of the disk (virtual filesystem).");
	add("DiskUsed_default", engine.files.capacity() - engine.files.free(), "Used bytes on the disk (virtual filesystem).");
	const os = nodeModule("node:os");
	if (!os) return list;
	const { memoryUsage } = (globalThis as unknown as { process: NodeJS.Process }).process;
	const load = os.loadavg();
	add("MemoryResident", memoryUsage().rss, "The amount of physical memory used by the server process, in bytes.");
	add("OSMemoryTotal", os.totalmem(), "The total amount of memory on the host system, in bytes.");
	add("OSMemoryAvailable", os.freemem(), "The amount of memory available to be used by programs, in bytes.");
	add("OSUptime", os.uptime(), "The uptime of the host server, in seconds.");
	for (const [i, minutes] of [1, 5, 15].entries()) {
		add(`LoadAverage${minutes}`, load[i]!, `The whole system load, averaged with exponential smoothing over ${minutes} minutes.`);
	}
	return list;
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
	defineTable<NumberItem>({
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
