import { bytesToString } from "../../common/bstr.ts";
import { nodeModule } from "../../common/node.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { now } from "../../interpreter/context.ts";
import type { PartWork } from "../mergetree/maintenance.ts";
import type { MutationStatus } from "../mergetree/mutation-queue.ts";
import type { DataPart } from "../mergetree/part.ts";
import type { MergeTreeTable } from "../mergetree/table.ts";
import type { Table } from "../table.ts";
import { fullPath, mergeTrees } from "./catalog-items.ts";
import { defineTable, type SystemTableDefinition } from "./system-table.ts";

/** What goes on now: queries, merges and mutations. */

const interfaces = { background: 1, tcp: 1, http: 2, postgres: 5, embedded: 6 } as const;
const methods = { get: 1, post: 2 } as const;

/** Addresses of version 4 are written as those of version 6. */
const address6 = (address = "::"): string => (address.includes(":") ? address : `::ffff:${address}`);
/** Work of the server itself, as that of views, has no client. */
const isBackground = ({ session }: QueryContext): boolean => session.client.interface === "background";
const addressOf = (query: QueryContext): string => (isBackground(query) ? address6("0.0.0.0") : address6(query.session.client.address));

interface MergeItem {
	readonly table: MergeTreeTable;
	readonly work: PartWork;
}

const sum = (parts: readonly DataPart[], of: (part: DataPart) => number): number => parts.reduce((total, part) => total + of(part), 0);

/** How much is done, from 0 to 1. */
function shareDone({ parts, progress }: PartWork): number {
	const rows = sum(parts, (part) => part.rows);
	return rows === 0 ? 0 : Math.min(1, progress.rowsRead / rows);
}

const mergeTypes: Readonly<Record<PartWork["reason"], string>> = {
	not_a_merge: "",
	regular: "Regular",
	ttl_delete: "TTLDelete",
	ttl_recompress: "TTLRecompress",
};
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

interface MutationItem {
	readonly table: Table;
	readonly mutation: MutationStatus;
}

interface ThreadItem {
	readonly id: number;
	readonly name: string;
	readonly query: string;
}

/** The threads of the process with their names, as Linux tells them; else only that of the engine. The first one runs all queries. */
function systemThreads(): Omit<ThreadItem, "query">[] {
	const fs = nodeModule("node:fs");
	const folder = "/proc/self/task";
	const ids = fs?.existsSync(folder) ? fs.readdirSync(folder) : [];
	const found: Omit<ThreadItem, "query">[] = [];
	for (const id of ids) {
		try {
			found.push({ id: Number(id), name: bytesToString(fs!.readFileSync(`${folder}/${id}/comm`)).trimEnd() });
		} catch {
			// It has ended in the meantime.
		}
	}
	return found.length > 0 ? found.sort((a, b) => a.id - b.id) : [{ id: 1, name: "main" }];
}

/** A thread counts once for each query that runs on it, or once if it has none. */
function* threads({ engine }: QueryContext): Generator<ThreadItem, void> {
	const [main, ...others] = systemThreads();
	const queries = [...engine.queries.keys()];
	for (const query of queries.length > 0 ? queries : [""]) yield { ...main!, query };
	for (const thread of others) yield { ...thread, query: "" };
}

/** Who has asked for a query. */
export const clientColumns = {
	is_initial_query: ["uint8", (query) => !isBackground(query)],
	user: ["string", (query) => query.currentUser],
	query_id: ["string", (query) => query.queryId],
	address: ["ipv6", addressOf],
	port: ["uint16", (query) => query.session.client.port],
	initial_user: ["string", (query) => query.currentUser],
	initial_query_id: ["string", (query) => query.origin?.initialQueryId ?? (isBackground(query) ? "" : query.queryId)],
	initial_address: ["ipv6", addressOf],
	initial_port: ["uint16", (query) => query.session.client.port],
	interface: ["uint8", (query) => interfaces[query.session.client.interface]],
	os_user: ["string", (query) => query.session.client.osUser],
	client_hostname: ["string", (query) => query.session.client.hostName],
	client_name: ["string", (query) => query.session.client.clientName],
	client_revision: ["uint64", (query) => query.session.client.revision],
	client_version_major: ["uint64", (query) => query.session.client.version?.[0]],
	client_version_minor: ["uint64", (query) => query.session.client.version?.[1]],
	client_version_patch: ["uint64", (query) => query.session.client.version?.[2]],
	http_method: ["uint8", (query) => query.session.client.httpMethod && methods[query.session.client.httpMethod]],
	http_user_agent: ["string", (query) => query.session.client.httpUserAgent],
	http_referer: ["string", (query) => query.session.client.httpReferer],
	forwarded_for: ["string", (query) => query.session.client.forwardedFor],
	quota_key: ["string", (query) => query.session.client.quotaKey],
} satisfies SystemTableDefinition<QueryContext>["columns"];

export const runningTables = [
	defineTable<QueryContext>({
		name: "processes",
		columns: {
			...clientColumns,
			elapsed: ["float64", (query) => Number(now() - query.queryStart) / 1e9],
			is_cancelled: ["uint8", (query) => query.cancelled],
			read_rows: ["uint64", (query) => query.progress.readRows],
			read_bytes: ["uint64", (query) => query.progress.readBytes],
			total_rows_approx: ["uint64", (query) => query.progress.totalRowsToRead],
			written_rows: ["uint64", (query) => query.progress.writtenRows],
			written_bytes: ["uint64", (query) => query.progress.writtenBytes],
			memory_usage: ["int64"],
			peak_memory_usage: ["int64"],
			query: ["string", (query) => query.loggedText || query.text],
			thread_ids: ["array(uint64)"],
			ProfileEvents: ["map(string, uint64)", (query) => new Map([...query.counters])],
			Settings: ["map(string, string)", (query) => query.settings.orderedChanges()],
			current_database: ["string", (query) => query.currentDatabase],
		},
		aliases: {
			"ProfileEvents.Names": ["array(string)", "map_keys(ProfileEvents)"],
			"ProfileEvents.Values": ["array(uint64)", "map_values(ProfileEvents)"],
			"Settings.Names": ["array(string)", "map_keys(Settings)"],
			"Settings.Values": ["array(string)", "map_values(Settings)"],
		},
		items: ({ engine }) => engine.queries.values(),
	}),
	defineTable<MergeItem>({
		name: "merges",
		columns: {
			database: ["string", ({ table }) => table.id.database],
			table: ["string", ({ table }) => table.id.name],
			elapsed: ["float64", ({ work }) => (Date.now() - work.started) / 1000],
			progress: ["float64", ({ work }) => shareDone(work)],
			num_parts: ["uint64", ({ work }) => work.parts.length],
			source_part_names: ["array(string)", ({ work }) => work.parts.map(({ name }) => name.toString())],
			result_part_name: ["string", ({ work }) => work.name.toString()],
			source_part_paths: ["array(string)", ({ work }) => work.parts.map((part) => `${fullPath(part.files, part.path)}/`)],
			result_part_path: ["string", ({ table, work }) => `${fullPath(work.reservation.disk.files, `${table.store.folder}/${work.name}`)}/`],
			partition_id: ["string", ({ work }) => work.name.partition],
			is_mutation: ["uint8", ({ work }) => work.isMutation],
			total_size_bytes_compressed: ["uint64", ({ work }) => sum(work.parts, (part) => part.bytes)],
			total_size_bytes_uncompressed: ["uint64", ({ work }) => sum(work.parts, (part) => part.totalSize.uncompressed)],
			total_size_marks: ["uint64", ({ work }) => sum(work.parts, (part) => part.granularity.marks)],
			bytes_read_uncompressed: ["uint64", ({ work }) => work.progress.bytesRead],
			rows_read: ["uint64", ({ work }) => work.progress.rowsRead],
			bytes_written_uncompressed: ["uint64", ({ work }) => work.progress.bytesWritten],
			rows_written: ["uint64", ({ work }) => work.progress.rowsWritten],
			columns_written: ["uint64", ({ work }) => (work.isMutation ? 0 : work.parts[0]!.columns.length)],
			memory_usage: ["uint64", ({ work }) => work.progress.memory],
			thread_id: ["uint64", ({ work }) => work.progress.thread],
			merge_type: ["string", ({ work }) => mergeTypes[work.reason]],
			merge_algorithm: ["string", ({ work }) => (work.isMutation ? "" : capital(work.progress.algorithm))],
		},
		*items(context) {
			for (const table of mergeTrees(context, undefined, true)) for (const work of table.maintenance.works) yield { table, work };
		},
	}),
	defineTable<MutationItem>({
		name: "mutations",
		columns: {
			database: ["string", ({ table }) => table.id.database],
			table: ["string", ({ table }) => table.id.name],
			mutation_id: ["string", ({ mutation }) => mutation.id],
			command: ["string", ({ mutation }) => mutation.command.trimStart()],
			create_time: ["datetime", ({ mutation }) => mutation.created * 1000],
			"block_numbers.partition_id": ["array(string)", () => [""]],
			"block_numbers.number": ["array(int64)", ({ mutation }) => [BigInt(mutation.version)]],
			parts_to_do_names: ["array(string)", ({ mutation }) => mutation.partsToDo],
			parts_to_do: ["int64", ({ mutation }) => mutation.partsToDo.length],
			is_done: ["uint8", ({ mutation }) => mutation.isDone],
			latest_failed_part: ["string", ({ mutation }) => mutation.failedPart],
			latest_fail_time: ["datetime", ({ mutation }) => mutation.failTime * 1000],
			latest_fail_reason: ["string", ({ mutation }) => mutation.failReason],
		},
		filterBy: ["database", "table"],
		*items(context) {
			for (const table of mergeTrees(context)) for (const mutation of table.mutations.statuses()) yield { table, mutation };
		},
	}),
	defineTable<ThreadItem>({
		name: "stack_trace",
		columns: {
			thread_name: ["string", (thread) => thread.name],
			thread_id: ["uint64", (thread) => thread.id],
			query_id: ["string", (thread) => thread.query],
			trace: ["array(uint64)"],
		},
		items: threads,
	}),
];
