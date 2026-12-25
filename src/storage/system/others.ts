import { DbError } from "../../common/errors.ts";
import { VERSION } from "../../common/version.ts";
import type { DictionaryEntry } from "../../dictionaries/loader.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { SettingChange } from "../../parser/ast.ts";
import type { PackageTask } from "../../udf/python/packages.ts";
import type { DefinitionHistory } from "../definition-history.ts";
import type { NamedCollection } from "../named-collections.ts";
import type { KnownSchema } from "../schema-cache.ts";
import type { Table } from "../table.ts";
import { allTables, maySee } from "./catalog-items.ts";
import { defineTable } from "./system-table.ts";

/** Facts about the server, and things that are configured, loaded or cached. */

const none = (): never[] => [];

/** Whether something is there that is loaded when it is needed. */
const loadStatus =
	"enum8('NOT_LOADED' = 0, 'LOADED' = 1, 'FAILED' = 2, 'LOADING' = 3, 'FAILED_AND_RELOADING' = 4, 'LOADED_AND_RELOADING' = 5, 'NOT_EXIST' = 6)";

const seesSecrets = "SHOW NAMED COLLECTIONS SECRETS";

interface InputItem {
	readonly table: Table;
	readonly settings: readonly SettingChange[];
	readonly history: DefinitionHistory | undefined;
}

function* inputs(context: QueryContext): Generator<InputItem, void> {
	for (const table of allTables(context)) {
		const { id, definition } = table;
		if (!definition?.input) continue;
		yield { table, settings: definition.storage?.settings ?? [], history: context.catalog.histories.find(id.uuid ?? "") };
	}
}

/** The texts of settings whose name fits. */
const textsOf = (settings: readonly SettingChange[], fits: (name: string) => boolean): string[] =>
	settings.flatMap(({ name, value }) => (fits(name) && value.type === "string" && value.value !== "" ? [value.value] : []));

export const otherTables = [
	defineTable<QueryContext>({
		name: "server",
		columns: {
			node_id: ["uint32", ({ engine }) => engine.services.server?.nodeId ?? 1],
			node_uuid: ["string", ({ engine }) => engine.services.server?.uuid ?? ""],
			hostname: ["string", ({ engine }) => engine.services.server?.hostName ?? "localhost"],
			cluster_id: ["string", () => "proton"],
			tcp_port: ["uint16", ({ engine }) => engine.services.server?.tcpPort],
			http_port: ["uint16", ({ engine }) => engine.services.server?.ports?.get("http_port")],
			grpc_port: ["uint16", ({ engine }) => engine.services.server?.ports?.get("grpc_port")],
			table_tcp_port: ["uint16", ({ engine }) => engine.services.server?.ports?.get("table_tcp_port")],
			table_http_port: ["uint16", ({ engine }) => engine.services.server?.ports?.get("table_http_port")],
			postgresql_port: ["uint16", ({ engine }) => engine.services.server?.ports?.get("postgresql_port")],
			memory_used_mb: ["uint32"],
			os_memory_free_mb: ["uint32"],
			cpu_usage: ["float64"],
			os_cpu_usage: ["float64"],
			disk_usage_percent: ["float64", ({ engine }) => 100 * (1 - engine.files.free() / engine.files.capacity())],
			total_materialized_views: ["uint32"],
			total_shards: ["uint32"],
			disk_io_stats: ["map(string, array(float64))"],
			disk_io_stats_updated: ["datetime64(3)"],
			status: ["string", () => "active"],
			uptime_seconds: ["uint64", ({ engine }) => (Date.now() - engine.startTime) / 1000],
		},
		items: (context) => [context],
	}),
	defineTable<readonly [name: string, value: string]>({
		name: "macros",
		columns: {
			macro: ["string", ([name]) => name],
			substitution: ["string", ([, value]) => value],
		},
		items: ({ engine }) => engine.macros,
	}),
	defineTable<InputItem>({
		name: "inputs",
		columns: {
			database: ["string", ({ table }) => table.id.database],
			name: ["string", ({ table }) => table.id.name],
			uuid: ["uuid", ({ table }) => table.id.uuid],
			type: ["string", ({ settings }) => textsOf(settings, (name) => name === "type")[0]],
			target_streams: ["array(string)", ({ settings }) => [...new Set(textsOf(settings, (name) => name.includes("target_stream")))].sort()],
			created: ["datetime64(3, 'UTC')", ({ history }) => history?.created],
			last_modified_by: ["string", ({ history }) => history?.versions.at(-1)?.modifiedBy],
			created_by: ["string", ({ history }) => history?.createdBy],
		},
		items: inputs,
	}),
	defineTable<never>({
		name: "merge_tree_metadata_cache",
		columns: {
			key: ["string"],
			value: ["string"],
		},
		items() {
			throw new DbError(
				"BAD_ARGUMENTS",
				"SELECT from system.merge_tree_metadata_cache table must contain condition like key = 'key' or key LIKE 'prefix%' in WHERE clause.",
			);
		},
	}),
	defineTable<DictionaryEntry>({
		name: "dictionaries",
		columns: {
			database: ["string", ({ id }) => id.database],
			name: ["string", ({ id }) => id.name],
			uuid: ["uuid", ({ id }) => id.uuid],
			status: [loadStatus, ({ status }) => status],
			origin: ["string", ({ file, id }) => file ?? id.uuid ?? `${id.database}.${id.name}`],
			type: ["string", ({ dictionary }) => dictionary?.typeName],
			"key.names": ["array(string)", ({ structure }) => structure.keyNames],
			"key.types": ["array(string)", ({ structure }) => structure.keyTypes.map(({ name }) => name)],
			"attribute.names": ["array(string)", ({ structure }) => structure.attributes.map(({ name }) => name)],
			"attribute.types": ["array(string)", ({ structure }) => structure.attributes.map(({ type }) => type.name)],
			bytes_allocated: ["uint64", ({ dictionary }) => dictionary?.bytesAllocated],
			hierarchical_index_bytes_allocated: ["uint64", ({ dictionary }) => dictionary?.hierarchicalIndexBytes],
			query_count: ["uint64", ({ dictionary }) => dictionary?.queries],
			hit_rate: ["float64", ({ dictionary }) => dictionary?.hitRate],
			found_rate: ["float64", ({ dictionary }) => dictionary?.foundRate],
			element_count: ["uint64", ({ dictionary }) => dictionary?.elementCount],
			load_factor: ["float64", ({ dictionary }) => dictionary?.loadFactor],
			source: ["string", ({ dictionary }) => dictionary?.source.description],
			lifetime_min: ["uint64", ({ dictionary }) => dictionary?.config.lifetime.min],
			lifetime_max: ["uint64", ({ dictionary }) => dictionary?.config.lifetime.max],
			loading_start_time: ["datetime", ({ loadingStart }) => loadingStart],
			last_successful_update_time: ["datetime", ({ lastSuccess }) => lastSuccess],
			loading_duration: ["float32", ({ loadingDuration }) => loadingDuration / 1000],
			last_exception: [
				"string",
				(entry) => {
					const error = entry.error ?? entry.dictionary?.lastError;
					return error && `${error.display()} (version ${VERSION})`;
				},
			],
			comment: ["string", ({ table }) => table.metadata.comment],
		},
		virtuals: { key: ["string", ({ structure }) => structure.keyDescription] },
		items(context) {
			if (!maySee(context, "SHOW DICTIONARIES")) return [];
			return [...context.engine.dictionaries.entries].filter(({ id: { database, name } }) =>
				maySee(context, "SHOW DICTIONARIES", database || "<no_database>", name),
			);
		},
	}),
	defineTable<never>({
		name: "models",
		columns: {
			name: ["string"],
			status: [loadStatus],
			origin: ["string"],
			type: ["string"],
			loading_start_time: ["datetime"],
			loading_duration: ["float32"],
			last_exception: ["string"],
		},
		items: none,
	}),
	defineTable<NamedCollection>({
		name: "named_collections",
		columns: {
			name: ["string", ({ name }) => name],
			collection: [
				"map(string, string)",
				({ entries }, context) => new Map([...entries].map(([key, { value }]) => [key, maySee(context, seesSecrets) ? value : "[HIDDEN]"])),
			],
			create_query: ["string", (collection, context) => collection.definition(maySee(context, seesSecrets))],
		},
		items: ({ engine }) => engine.namedCollections,
	}),
	defineTable<never>({
		name: "graphite_retentions",
		engine: "SystemGraphite",
		columns: {
			config_name: ["string"],
			rule_type: ["string"],
			regexp: ["string"],
			function: ["string"],
			age: ["uint64"],
			precision: ["uint64"],
			priority: ["uint16"],
			is_default: ["uint8"],
			"Tables.database": ["array(string)"],
			"Tables.table": ["array(string)"],
		},
		items: none,
	}),
	defineTable<PackageTask>({
		name: "python_package_tasks",
		columns: {
			task_id: ["string", (task) => task.id],
			status: ["string", (task) => task.status],
			package_name: ["string", (task) => task.name],
			installed_version: ["string", (task) => task.version],
			operation: ["string", (task) => task.operation],
			error_code: ["int32", (task) => task.error?.code ?? 0],
			error_message: ["string", (task) => task.error?.message ?? ""],
			created_at: ["datetime64(3)", (task) => task.created],
			started_at: ["nullable(datetime64(3))", (task) => task.started ?? null],
			completed_at: ["nullable(datetime64(3))", (task) => task.completed ?? null],
		},
		items: ({ engine: { userFunctions } }) => (userFunctions.code.isAvailable("python") ? userFunctions.code.packages.tasks : []),
	}),
	defineTable<never>({
		name: "asynchronous_inserts",
		engine: "AsynchronousInserts",
		columns: {
			query: ["string"],
			database: ["string"],
			table: ["string"],
			format: ["string"],
			first_update: ["datetime64(6)"],
			total_bytes: ["uint64"],
			"entries.query_id": ["array(string)"],
			"entries.bytes": ["array(uint64)"],
		},
		items: none,
	}),
	defineTable<never>({
		name: "distribution_queue",
		columns: {
			database: ["string"],
			table: ["string"],
			data_path: ["string"],
			is_blocked: ["uint8"],
			error_count: ["uint64"],
			data_files: ["uint64"],
			data_compressed_bytes: ["uint64"],
			broken_data_files: ["uint64"],
			broken_data_compressed_bytes: ["uint64"],
			last_exception: ["string"],
		},
		items: none,
	}),
	defineTable<readonly [storage: string, schema: KnownSchema]>({
		name: "schema_inference_cache",
		engine: "SystemSettingsChanges",
		columns: {
			storage: ["string", ([storage]) => storage],
			source: ["string", ([, { source }]) => source],
			format: ["string", ([, { format }]) => format],
			additional_format_info: ["string", ([, { key }]) => key],
			registration_time: ["datetime", ([, { registered }]) => registered * 1000],
			schema: ["string", ([, { columns }]) => columns.all.map(({ name, type }) => `${name} ${type.name}`).join(", ")],
		},
		items: ({ engine: { schemas } }) => [
			...Array.from(schemas.file, (schema) => ["File", schema] as const),
			...Array.from(schemas.url, (schema) => ["URL", schema] as const),
		],
	}),
	defineTable<never>({
		name: "scheduler",
		columns: {
			resource: ["string"],
			path: ["string"],
			type: ["string"],
			weight: ["float64"],
			priority: ["int64"],
			is_active: ["uint8"],
			active_children: ["uint64"],
			dequeued_requests: ["uint64"],
			canceled_requests: ["uint64"],
			dequeued_cost: ["int64"],
			canceled_cost: ["int64"],
			busy_periods: ["uint64"],
			vruntime: ["nullable(float64)"],
			system_vruntime: ["nullable(float64)"],
			queue_length: ["nullable(uint64)"],
			queue_cost: ["nullable(int64)"],
			budget: ["nullable(int64)"],
			is_satisfied: ["nullable(uint8)"],
			inflight_requests: ["nullable(int64)"],
			inflight_cost: ["nullable(int64)"],
			max_requests: ["nullable(int64)"],
			max_cost: ["nullable(int64)"],
		},
		items: none,
	}),
];
