import { DbError } from "../../common/errors.ts";
import type {
	ColumnDeclaration,
	CreateQuery,
	Expression,
	FunctionCall,
	IndexDeclaration,
	LiteralValue,
	SettingChange,
} from "../../parser/ast.ts";
import { parseCall, parseExpression } from "../../parser/index.ts";
import { StorageSettings } from "../../storage/mergetree/settings.ts";
import { isMaterializedView } from "../../storage/view-kinds.ts";
import { parseTypeNode } from "../../types/index.ts";
import { call, identifier } from "../tree.ts";

/** What `CREATE STREAM` adds to a definition: columns for the time and number of each event, keys and the engine. */

const EVENT_TIME = "_tp_time";
const INDEX_TIME = "_tp_index_time";
const SEQUENCE_NUMBER = "_tp_sn";
const DELTA = "_tp_delta";
const MESSAGE_KEY = "_tp_message_key";
const windowColumns = new Set(["window_start", "window_end"]);

const engine = (name: string, ...args: Expression[]): FunctionCall => ({ kind: "function", name, args, noBrackets: true });
const uint = (value: number): Expression => ({ kind: "literal", value: { type: "uint64", value: BigInt(value) } });

/** The value of a setting of a stream, if it is there. */
export function storageSetting({ storage }: CreateQuery, name: string): LiteralValue | undefined {
	return storage?.settings?.find((change) => change.name === name)?.value;
}

const textSetting = (query: CreateQuery, name: string): string => {
	const value = storageSetting(query, name);
	return value?.type === "string" ? value.value : "";
};

const choices: Readonly<Record<string, { values: readonly string[]; text: string }>> = {
	logstore_subscription_mode: { values: ["shared", "dedicated"], text: "'shared' or 'dedicated'" },
	logstore_auto_offset_reset: { values: ["earliest", "latest"], text: "'earliest' or 'latest'" },
	ingest_mode: { values: ["async", "sync"], text: "'async' or 'sync'" },
	storage_type: { values: ["hybrid", "streaming", "memory"], text: "'hybrid' or 'streaming' or 'memory'" },
};

export function checkStreamSettings(query: CreateQuery): void {
	for (const [name, { values, text }] of Object.entries(choices)) {
		const value = textSetting(query, name);
		if (value && !values.includes(value)) throw new DbError("INVALID_SETTING_VALUE", `${name} only supports ${text}`);
	}
}

/** `Stream(1, rand())`, or what the configuration of the server says in `defaults`. */
export function addStreamEngine(query: CreateQuery, defaults: readonly SettingChange[] = []): void {
	query.storage ??= { kind: "storage" };
	const { storage } = query;
	const usual = new StorageSettings(defaults);
	const shards = storageSetting(query, "shards") ?? { type: "uint64", value: BigInt(usual.number("default_shards")) };
	const text = textSetting(query, "sharding_expr") || usual.string("default_sharding_expr");
	const sharding = text ? parseCall(text) : storage.primaryKey ? call("weak_hash32", structuredClone(storage.primaryKey)) : call("rand");
	storage.engine = engine("Stream", { kind: "literal", value: shards }, sharding);
}

/** The engine of `CREATE EXTERNAL STREAM`. */
export function addExternalEngine(query: CreateQuery): void {
	if (query.storage?.engine?.name === "ExternalTable") return;
	query.storage ??= { kind: "storage" };
	const text = textSetting(query, "sharding_expr");
	query.storage.engine = engine("ExternalStream", ...(text ? [parseCall(text)] : []));
}

const reservedTypes: Readonly<Record<string, string>> = {
	[EVENT_TIME]: "datetime64",
	[INDEX_TIME]: "datetime64",
	[SEQUENCE_NUMBER]: "int64",
	[DELTA]: "int8",
};

function checkReserved({ name, type }: ColumnDeclaration): void {
	const isReserved = (name.startsWith("_tp_") && name !== MESSAGE_KEY) || windowColumns.has(name);
	if (!isReserved) return;
	const wanted = reservedTypes[name];
	if (!wanted) throw new DbError("ILLEGAL_COLUMN", `Column ${name} is reserved, should not used in create query.`);
	if (!type) throw new DbError("ILLEGAL_COLUMN", `Reserved column ${name} can't be alias`);
	if (type.name === wanted) return;
	const shown = name === SEQUENCE_NUMBER ? "int64 " : wanted;
	throw new DbError("ILLEGAL_COLUMN", `Column ${name} is reserved, expected type '${shown}' but actual type 'DataType_${type.name}'.`);
}

const minmaxIndex = (name: string, column: string): IndexDeclaration => ({
	kind: "index",
	name,
	expression: identifier(column),
	type: engine("minmax"),
	granularity: 32n,
});

/** Adds the columns that every stream has. The columns of the query must be there already. */
export function addReservedColumns(query: CreateQuery): void {
	const definition = query.columns;
	if (!definition || definition.columns.length === 0) {
		throw new DbError("ILLEGAL_COLUMN", "Columns is empty no column has been defined.");
	}
	const { columns } = definition;
	for (const column of columns) checkReserved(column);
	const names = new Set(columns.map(({ name }) => name));
	const isStored = !isMaterializedView(query.object);
	const codec = (...codecs: string[]): { codec?: FunctionCall } =>
		isStored ? { codec: call("CODEC", ...codecs.map((name) => engine(name))) } : {};
	const indexes: IndexDeclaration[] = [];
	const addIndex = (name: string, column: string): void => {
		if (isStored && !definition.indices?.some((index) => index.name === name)) indexes.push(minmaxIndex(name, column));
	};

	if (!names.has(EVENT_TIME)) {
		const given = storageSetting(query, "event_time_column");
		const text = given ? textSetting(query, "event_time_column") : "now64(3, 'UTC')";
		columns.push({
			kind: "column",
			name: EVENT_TIME,
			type: parseTypeNode("datetime64(3, 'UTC')"),
			...(text && { default: { type: "default", expression: parseExpression(text) } }),
			...codec("DoubleDelta", "ZSTD"),
		});
	}
	addIndex("_tp_time_index", EVENT_TIME);
	if (!names.has(SEQUENCE_NUMBER)) {
		columns.push({ kind: "column", name: SEQUENCE_NUMBER, type: { name: "int64" }, ...codec("Delta", "ZSTD") });
	}
	addIndex("_tp_sn_index", SEQUENCE_NUMBER);
	const mode = textSetting(query, "mode");
	if (!names.has(DELTA) && (mode === "changelog" || mode === "changelog_kv")) {
		columns.push({ kind: "column", name: DELTA, type: { name: "int8" }, default: { type: "default", expression: uint(1) } });
	}
	if (indexes.length > 0) definition.indices = [...(definition.indices ?? []), ...indexes];
}

/** `ORDER BY` and `PARTITION BY` if there are none. */
export function addStreamKeys(query: CreateQuery): void {
	const storage = query.storage!;
	const mode = textSetting(query, "mode");
	if (mode === "versioned_kv" || mode === "changelog_kv") {
		if (storage.primaryKey) return;
		throw new DbError("SYNTAX_ERROR", "Primary key is required for changelog kv or versioned kv stream");
	}
	if (!storage.orderBy && !storage.primaryKey) storage.orderBy = call("to_start_of_hour", identifier(EVENT_TIME));
	storage.partitionBy ??= call("to_YYYYMM", identifier(EVENT_TIME));
}
