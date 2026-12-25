import { encodeUtf8 } from "../../common/bstr.ts";
import { allSettings, type SettingInfo, type Settings, threadCount } from "../../common/settings.ts";
import { settingAliases } from "../../common/settings-list.ts";
import type { Engine, QueryContext } from "../../interpreter/context.ts";
import { StorageSettings } from "../mergetree/settings.ts";
import { configurableStreamSettings, mergeTreeSettings, type SettingRow, streamSettings } from "../mergetree/settings-list.ts";
import { serverSettings } from "./lists.ts";
import { defineTable } from "./system-table.ts";

/** `system.settings` and the settings of streams and of the server. */

/** What the profile `default` of Proton sets, with the values that it takes the place of. */
const profileSettings: Readonly<Record<string, string>> = {
	exec_mode: "normal",
	asterisk_include_reserved_columns: "1",
	storage_commit_pool_size: "64",
	nlog_adhoc_pool_size: "8",
	max_idempotent_ids: "1000",
	synchronous_ddl: "1",
	query_mode: "streaming",
	query_resource_group: "shared",
	enable_light_ingest: "1",
	_tp_enable_log_stream_expr: "0",
	async_ingest_block_timeout_ms: "120000",
	aysnc_ingest_max_outstanding_blocks: "10000",
	_tp_internal_system_open_sesame: "1",
	javascript_max_memory_bytes: "209715200",
	v8_log_interval_ms: "30000",
	recovery_policy: "strict",
	recovery_retry_for_same_error: "1000000000000",
	max_block_size: "65409",
	max_insert_block_size: "65409",
	optimize_aggregation_emit_on_updates: "1",
	asterisk_include_tp_sn_column: "0",
	max_hot_keys: "100000",
	default_hash_table: "memory",
	default_hash_join: "memory",
	query_timeout_sec: "30",
};

interface SettingItem {
	readonly name: string;
	readonly aliasFor: string;
	readonly info: SettingInfo;
}

const aliasesOf = new Map<string, string[]>();
for (const [alias, name] of Object.entries(settingAliases)) aliasesOf.set(name, [...(aliasesOf.get(name) ?? []), alias]);

function* settings(): Generator<SettingItem, void> {
	for (const info of allSettings()) {
		yield { name: info.name, aliasFor: "", info };
		for (const alias of aliasesOf.get(info.name) ?? []) yield { name: alias, aliasFor: info.name, info };
	}
}

/** What the configuration says, or else what that of Proton does. */
function serverValue([name, type, , , usual]: (typeof serverSettings)[number], { engine }: QueryContext): string | undefined {
	const value = engine.serverSettings?.get(name) ?? usual;
	return type === "Bool" && value !== undefined ? String(Number(/^(true|yes|on|1)$/i.test(value))) : value;
}

/** Settings that count threads tell how many there are if nobody set them. */
const shown = (type: string, value: string): string => (type === "MaxThreads" && value === "0" ? `'auto(${threadCount()})'` : value);
const valueOf = (info: SettingInfo, values: Settings): string => shown(info.type, values.string(info.name));
const isChanged = ({ name }: SettingInfo, values: Settings): boolean =>
	values.isChanged(name) || (name in profileSettings && !values.isReset(name));

/** What the configuration of Proton sets for all streams. It stands for that of an engine without one. */
const configured: Readonly<Record<string, string>> = {
	default_shards: "1",
	default_sharding_expr: "",
	ingest_mode: "sync",
	logstore: "nativelog",
	storage_type: "hybrid",
	logstore_codec: "none",
	logstore_retention_bytes: "0",
	logstore_retention_ms: "0",
};

function streamValue(name: string, { streamSettings: given }: Engine): string | undefined {
	if (!given) return configured[name];
	return given.some((change) => change.name === name) ? new StorageSettings(given).string(name) : undefined;
}

export const settingTables = [
	defineTable<SettingItem>({
		name: "settings",
		columns: {
			name: ["string", ({ name }) => name],
			value: ["string", ({ info }, context) => valueOf(info, context.settings)],
			changed: ["uint8", ({ info }, context) => isChanged(info, context.settings)],
			description: ["string", ({ info }) => encodeUtf8(info.description)],
			min: ["nullable(string)", ({ name }, { settings }) => settings.rules?.limitsOf(settings, name).min ?? null],
			max: ["nullable(string)", ({ name }, { settings }) => settings.rules?.limitsOf(settings, name).max ?? null],
			readonly: ["uint8", ({ name }, { settings }) => settings.rules?.limitsOf(settings, name).isConst],
			type: ["string", ({ info }) => info.type],
			default: ["string", ({ info }) => shown(info.type, profileSettings[info.name] ?? info.value)],
			alias_for: ["string", ({ aliasFor }) => aliasFor],
		},
		items: settings,
	}),
	defineTable<SettingRow>({
		name: "stream_settings",
		columns: {
			name: ["string", ([name]) => name],
			value: ["string", ([name, type, value], { engine }) => streamValue(name, engine) ?? shown(type, value)],
			changed: ["uint8", ([name], { engine }) => streamValue(name, engine) !== undefined],
			description: ["string", ([, , , description]) => description],
			min: ["nullable(string)", () => null],
			max: ["nullable(string)", () => null],
			readonly: ["uint8"],
			type: ["string", ([, type]) => type],
		},
		items: () => [...mergeTreeSettings, ...streamSettings, ...configurableStreamSettings],
	}),
	defineTable<(typeof serverSettings)[number]>({
		name: "server_settings",
		columns: {
			name: ["string", ([name]) => name],
			value: ["string", (setting, context) => serverValue(setting, context) ?? setting[2]],
			default: ["string", ([, , byDefault]) => byDefault],
			changed: ["uint8", (setting, context) => serverValue(setting, context) !== undefined],
			description: ["string", ([, , , description]) => description],
			type: ["string", ([, type]) => type],
		},
		items: () => serverSettings,
	}),
];
