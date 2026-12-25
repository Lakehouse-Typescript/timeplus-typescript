import { decodeUtf8, encodeUtf8 } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { settingText } from "../../interpreter/setting-changes.ts";
import { formatNode } from "../../parser/index.ts";
import { MaterializedViewTable } from "../../storage/matview/table.ts";
import { StreamTable } from "../../storage/stream/table.ts";
import { nameOf, type Table } from "../../storage/table.ts";
import { checkColumns, columnDefinition, columnsIn, describeColumn } from "./column-json.ts";
import { checkSchema, type Json, type JsonObject, type Schema, textOf } from "./json.ts";
import type { Answer, RestRequest } from "./request.ts";

/** `/v1/ddl/streams`, `/v2/ddl/<database>/streams`, `/v1/ddl/rawstores` and `/v1/ddl/externalstreams` */

const text = decodeUtf8;

const granularities: Readonly<Record<string, string>> = {
	M: "to_YYYYMM(`_tp_time`)",
	D: "to_YYYYMMDD(`_tp_time`)",
	H: "to_start_of_hour(`_tp_time`)",
	m: "to_start_of_minute(`_tp_time`)",
};

const streamSchema: Schema = {
	required: { name: "string", columns: "array" },
	optional: {
		shards: "int",
		event_time_column: "string",
		order_by_expression: "string",
		order_by_granularity: "string",
		primary_key: "string",
		secondary_indexes: "array",
		partition_by_expression: "string",
		partition_by_granularity: "string",
		ttl_expression: "string",
		mode: "string",
		created_by: "string",
		last_modified_by: "string",
	},
};

/** Streams for lines of text with a time, a source and a type of the source. */
const rawStoreSchema: Schema = {
	required: { name: "string" },
	optional: { shards: "int", order_by_granularity: "string", partition_by_granularity: "string", ttl_expression: "string" },
};
const rawStoreColumns = [
	"`_raw` string",
	"`_tp_time` datetime64(3, 'UTC') DEFAULT now64(3, 'UTC') CODEC (DoubleDelta, LZ4)",
	"`_tp_index_time` datetime64(3, 'UTC') DEFAULT 0 CODEC (DoubleDelta, LZ4)",
	"`sourcetype` low_cardinality(string)",
	"`source` string",
	"`host` string",
];

const changeSchema: Schema = {
	optional: { ttl_expression: "string", logstore_retention_bytes: "int", logstore_retention_ms: "int" },
};

const externalStreamSchema: Schema = {
	required: { name: "string", columns: "array", settings: "array" },
	optional: { event_time_column: "string" },
};

/** Settings of the log that can be seen and changed. */
const logSettings: Readonly<Record<string, number>> = {
	logstore_flush_messages: 1000,
	logstore_flush_ms: 120_000,
	logstore_retention_bytes: 0,
	logstore_retention_ms: 0,
};

/** Parameters of the request that become settings of a new stream, with their values if there are only some. */
const storageParameters: readonly (readonly [name: string, ...values: string[]])[] = [
	["logstore_cluster_id"],
	["logstore_subscription_mode", "shared", "dedicated"],
	["logstore_auto_offset_reset", "earliest", "latest"],
	["logstore_request_required_acks"],
	["logstore_request_timeout_ms"],
	["logstore_retention_bytes"],
	["logstore_retention_ms"],
	["logstore_flush_messages"],
	["logstore_flush_ms"],
	["ingest_mode", "async", "sync"],
	["flush_threshold_ms"],
	["flush_threshold_count"],
	["flush_threshold_bytes"],
	["storage_type", "hybrid", "streaming", "memory"],
	["logstore"],
];

const findTable = ({ context, database }: RestRequest, name: string): Table | undefined =>
	context.catalog.find({ database: encodeUtf8(database), name: encodeUtf8(name) });

// ---- What streams there are

/** When and by whom a stream was made and changed, for those whose definitions have a history. */
export function describeHistory({ context: { catalog } }: RestRequest, { id }: Table): JsonObject {
	const history = id.uuid ? catalog.histories.find(id.uuid) : undefined;
	const last = history?.versions.at(-1);
	if (!history || !last) return {};
	return {
		created_by: text(history.createdBy),
		last_modified_by: text(last.modifiedBy),
		created_at: history.created,
		last_modified_at: last.modified,
	};
}

function ttlText({ definition }: Table): string | undefined {
	const ttl = definition?.storage?.ttl;
	return ttl && text(formatNode({ kind: "storage", ttl }).replace(/^\s*TTL /, ""));
}

function describeLog(stream: StreamTable): JsonObject {
	const settings: Record<string, Json> = { ...logSettings };
	for (const { name, value } of stream.metadata.settings) if (Object.hasOwn(logSettings, name)) settings[name] = Number(settingText(value));
	return settings;
}

/** What is told of streams only, or of the stream behind a materialized view. */
function describeStorage(table: Table, details: Table): JsonObject {
	const ttl = ttlText(details);
	return {
		...(details instanceof StreamTable && describeLog(details)),
		...(ttl !== undefined && { ttl }),
		...(details !== table && { target_stream: text(`${details.id.database}.${details.id.name}`) }),
	};
}

const tableColumns = [
	"database",
	"name",
	"engine",
	"mode",
	"to_string(uuid)",
	"is_input",
	"engine_full",
	"partition_key",
	"sorting_key",
	"primary_key",
] as const;
export type TableRow = Record<(typeof tableColumns)[number], string>;

const quoted = (name: string): string => `'${name.replace(/['\\]/g, "\\$&")}'`;

/** Rows of `system.tables`, of a whole database or of one table. */
export function readTables(request: RestRequest, name: string): Promise<TableRow[]> {
	const condition = name === "" ? "" : ` AND name = ${quoted(name)}`;
	const where = `database = ${quoted(request.database)}${condition} AND engine != 'Dictionary'`;
	return request.read(tableColumns, `system.tables WHERE ${where}`);
}

const isRawStore = ({ engine_full }: TableRow): boolean => engine_full.includes("subtype = 'rawstore'");

function describeStream(request: RestRequest, row: TableRow): Json {
	const table = findTable(request, row.name);
	if (!table?.definition) return undefined;
	const target = table instanceof MaterializedViewTable && table.isReady ? table.target() : table;
	return {
		name: row.name,
		database: row.database,
		engine: row.engine,
		uuid: row["to_string(uuid)"],
		order_by_expression: row.sorting_key,
		partition_by_expression: row.partition_key,
		mode: row.mode,
		primary_key: row.primary_key,
		...describeStorage(table, target),
		...describeHistory(request, table),
		columns: (table.definition.columns?.columns ?? []).map(describeColumn),
	};
}

function describeRawStore(request: RestRequest, row: TableRow): Json {
	const table = findTable(request, row.name);
	const ttl = table && ttlText(table);
	return {
		name: row.name,
		database: row.database,
		engine: row.engine,
		order_by_expression: row.sorting_key,
		partition_by_expression: row.partition_key,
		...(ttl !== undefined && { ttl }),
	};
}

async function list(request: RestRequest, wantsRaw: boolean): Promise<Answer> {
	const { path, database, context } = request;
	const name = path.get("stream") ?? "";
	if (!context.catalog.database(encodeUtf8(database))) {
		return request.refuse("UNKNOWN_DATABASE", `Databases ${database} does not exist.`, 404);
	}
	const rows = await readTables(request, name);
	if (name !== "" && rows.length === 0) {
		return request.refuse("UNKNOWN_STREAM", `No stream named '${name}' in database '${database}'`, 404);
	}
	const showsInner = request.flag("include_internal_streams", context.settings.bool("include_internal_streams"));
	const shown = rows.filter((row) => isRawStore(row) === wantsRaw && (showsInner || !row.name.startsWith(".inner.")));
	const describe = wantsRaw ? describeRawStore : describeStream;
	return request.done({ data: shown.map((row) => describe(request, row)).filter((stream) => stream !== undefined) });
}

export const listStreams = (request: RestRequest): Promise<Answer> => list(request, false);
export const listRawStores = (request: RestRequest): Promise<Answer> => list(request, true);

// ---- New streams

function checkCommon(payload: JsonObject): string | undefined {
	for (const name of ["partition_by_granularity", "order_by_granularity"]) {
		if (payload[name] !== undefined && !Object.hasOwn(granularities, textOf(payload[name]))) {
			return `Invalid ${name}, only \`m, H, D, M\` are supported`;
		}
	}
	return payload.shards !== undefined && Number(payload.shards) < 1 ? `Invalid shards=${textOf(payload.shards)}` : undefined;
}

function checkStream(payload: JsonObject): string | undefined {
	const problem = checkSchema(streamSchema, payload) ?? checkColumns(columnsIn(payload));
	if (problem) return problem;
	const mode = textOf(payload.mode ?? "append");
	if (!["append", "changelog", "changelog_kv", "versioned_kv"].includes(mode)) {
		return "Storage 'mode' can be only 'append', 'changelog', 'changelog_kv' or 'versioned_kv'";
	}
	if (mode.endsWith("_kv")) {
		if (payload.primary_key === undefined) return "changelog kv or versioned kv storage mode requires 'PRIMARY KEY'";
		if (payload.order_by_expression !== undefined && payload.order_by_expression !== payload.primary_key) {
			return "changelog kv or versioned kv storage mode requires 'ORDER BY' is the same as 'PRIMARY KEY'";
		}
	}
	return checkCommon(payload);
}

/** The columns of a new stream with those that every stream has. */
function streamColumns(payload: JsonObject): string[] {
	const names = new Set(columnsIn(payload).map(({ name }) => name));
	const columns = columnsIn(payload).map(columnDefinition);
	const time = payload.event_time_column;
	columns.push(
		`\`_tp_time\` datetime64(3, 'UTC') DEFAULT ${time === undefined ? "now64(3, 'UTC') CODEC (DoubleDelta, ZSTD)" : textOf(time)}`,
		"`_tp_sn` int64 CODEC (Delta, ZSTD)",
	);
	if (!names.has("_tp_delta") && /^changelog(_kv)?$/.test(textOf(payload.mode))) columns.push("`_tp_delta` int8 DEFAULT 1");
	return columns;
}

interface StreamParts {
	readonly subtype: "tabular" | "rawstore";
	readonly columns: readonly string[];
	readonly orderBy: string;
	readonly partitionBy: string;
}

/** The settings of a new stream that stand in the parameters of the request. */
function* givenSettings({ form }: RestRequest): Generator<string, void> {
	for (const [name, ...values] of storageParameters) {
		const value = text(form.get(name) ?? "");
		if (value === "") continue;
		if (values.length > 0 && !values.includes(value)) {
			const known = values.map((one) => `'${one}'`).join(" or ");
			throw new DbError("INVALID_SETTING_VALUE", `${name} only supports ${known}`);
		}
		yield `${name}='${value}'`;
	}
}

async function create(request: RestRequest, payload: JsonObject, parts: StreamParts): Promise<Answer> {
	const { form, context, database } = request;
	const name = textOf(payload.name);
	if (findTable(request, name)) {
		return request.refuse("STREAM_ALREADY_EXISTS", `Stream '${database}.${name}' already exists.`);
	}
	context.settings.set("synchronous_ddl", (form.get("synchronous_ddl") ?? "1") === "1" ? "1" : "0");
	const primaryKey = payload.primary_key === undefined ? parts.orderBy : textOf(payload.primary_key);
	const byDefault = payload.primary_key === undefined ? "rand()" : `weak_hash32((${primaryKey}))`;
	const sharding = payload.shard_by_expression === undefined ? byDefault : textOf(payload.shard_by_expression);
	const [uuid, hostShards] = [form.get("uuid") ?? "", form.get("host_shards") ?? ""];
	const settings = [
		`subtype='${parts.subtype}'`,
		...(payload.mode === undefined ? [] : [`mode='${textOf(payload.mode)}'`]),
		...(hostShards === "" ? [] : [`host_shards='${hostShards}'`]),
		...givenSettings(request),
	];
	const sql = [
		`CREATE STREAM \`${database}\`.\`${name}\`${uuid === "" ? "" : ` UUID '${uuid}'`} (${parts.columns.join(", ")})`,
		`ENGINE = Stream(${textOf(payload.shards ?? 1)}, ${sharding})`,
		`PARTITION BY ${parts.partitionBy} PRIMARY KEY (${primaryKey}) ORDER BY (${parts.orderBy})`,
		...(payload.ttl_expression === undefined ? [] : [`TTL ${textOf(payload.ttl_expression)}`]),
		`SETTINGS ${settings.join(", ")}`,
	];
	await request.run(sql.join(" "));
	return request.done();
}

export async function createStream(request: RestRequest): Promise<Answer> {
	const payload = await request.payload();
	const refusal = request.refuseIf(checkStream(payload));
	if (refusal) return refusal;
	return create(request, payload, {
		subtype: "tabular",
		columns: streamColumns(payload),
		orderBy: textOf(payload.order_by_expression || payload.primary_key) || granularities[textOf(payload.order_by_granularity ?? "D")]!,
		partitionBy: textOf(payload.partition_by_expression) || granularities[textOf(payload.partition_by_granularity ?? "M")]!,
	});
}

export async function createRawStore(request: RestRequest): Promise<Answer> {
	const payload = await request.payload();
	const refusal = request.refuseIf(checkSchema(rawStoreSchema, payload) ?? checkCommon(payload));
	if (refusal) return refusal;
	return create(request, payload, {
		subtype: "rawstore",
		columns: rawStoreColumns,
		orderBy: `${granularities[textOf(payload.order_by_granularity ?? "m")]}, sourcetype`,
		partitionBy: granularities[textOf(payload.partition_by_granularity ?? "D")]!,
	});
}

export async function createExternalStream(request: RestRequest): Promise<Answer> {
	const payload = await request.payload();
	const settings = (payload.settings ?? []) as readonly JsonObject[];
	let problem = checkSchema(externalStreamSchema, payload) ?? checkColumns(columnsIn(payload), true);
	for (const setting of problem ? [] : settings) problem ??= checkSchema({ required: { key: "string", value: "string" } }, setting);
	const refusal = request.refuseIf(problem);
	if (refusal) return refusal;
	const name = textOf(payload.name);
	const { database } = request;
	if (findTable(request, name)) {
		return request.refuse("STREAM_ALREADY_EXISTS", `Stream '${database}.${name}' already exists.`);
	}
	const columns = columnsIn(payload).map(columnDefinition).join(", ");
	const values = settings.map(({ key, value }) => `${textOf(key)}='${textOf(value)}'`).join(",");
	await request.run(`CREATE EXTERNAL STREAM \`${database}\`.\`${name}\` (${columns}) SETTINGS ${values}`);
	return request.done();
}

// ---- Changes

/** The answer for a stream that is not there. */
function refuseUnknown(request: RestRequest, name: string): Answer | undefined {
	if (findTable(request, name)) return undefined;
	const { database } = request;
	return request.refuse("UNKNOWN_STREAM", `Stream ${text(nameOf({ database, name }))} doesn't exist`);
}

export async function changeStream(request: RestRequest): Promise<Answer> {
	const { path, database } = request;
	const payload = await request.payload();
	// The newer paths know the database, and look at nothing else.
	const refusal = path.has("database") ? undefined : request.refuseIf(checkSchema(changeSchema, payload));
	if (refusal) return refusal;
	const name = path.get("stream")!;
	const unknown = refuseUnknown(request, name);
	if (unknown) return unknown;
	const stream = `ALTER STREAM ${database}.\`${name}\``;
	const ttl = payload.ttl_expression;
	if (ttl !== undefined) await request.run(ttl === "" ? `${stream} REMOVE TTL` : `${stream} MODIFY TTL ${textOf(ttl)}`);
	const names = Object.keys(logSettings).sort();
	const settings = names.flatMap((setting) => (payload[setting] === undefined ? [] : [`${setting}=${textOf(payload[setting])}`]));
	if (settings.length > 0) await request.run(`${stream} MODIFY SETTING ${settings.join(",")}`);
	return ttl === undefined && settings.length === 0 ? { status: 200, body: "" } : request.done();
}

export async function dropStream(request: RestRequest): Promise<Answer> {
	const { path, database, form } = request;
	const name = path.get("stream")!;
	const mode = form.get("mode") ?? "drop";
	if (mode !== "drop" && mode !== "truncate") return request.refuse("BAD_REQUEST_PARAMETER", `No support delete mode: ${mode}`);
	const unknown = refuseUnknown(request, name);
	if (unknown) return unknown;
	await request.run(`${mode.toUpperCase()} STREAM ${database}.\`${name}\``);
	return request.done();
}
