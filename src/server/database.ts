import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { AccessControl } from "../access/access-control.ts";
import { NativeRemotes } from "../client/remotes.ts";
import { encodeUtf8 } from "../common/bstr.ts";
import type { LogLevel } from "../common/loggers.ts";
import { setMasks } from "../common/masks.ts";
import { settingInfo } from "../common/settings.ts";
import { randomUuid } from "../common/uuid.ts";
import { NodeHost } from "../connectors/node-host.ts";
import { type EngineOptions, LocalEngine } from "../engine.ts";
import type { SettingChange } from "../parser/ast.ts";
import { DiskFiles } from "../storage/disk-files.ts";
import type { Files } from "../storage/files.ts";
import { mergeTreeSettingInfo } from "../storage/mergetree/settings.ts";
import { defaultLogOptions, type LogOptions } from "../storage/nativelog/log.ts";
import { NodeScripts } from "../storage/node-scripts.ts";
import { MergeThreads, usualQueryThreads } from "../storage/threads/merge-threads.ts";
import type { CheckpointLimits } from "../streaming/checkpoints/index.ts";
import { setServerTimeZone } from "../types/index.ts";
import { ConfiguredDictionaries } from "./config/dictionaries.ts";
import type { LiveConfig } from "./config/live.ts";
import { loadConfig } from "./config/load.ts";
import { Configuration } from "./config/node.ts";
import { readMasks, readQueryLog } from "./config/query-log.ts";
import { configuredFetch, outgoingTls } from "./config/tls.ts";
import { nodeNetwork } from "./network.ts";

/** The database of a server that has one of its own, in the folder that the configuration names. */

export interface DatabaseOptions {
	readonly config: Configuration;
	/** Those of its values that can change later. */
	readonly live: LiveConfig;
	/** Where the configuration was read, to find the files that it names. */
	readonly configPath: string | undefined;
	readonly displayName: string;
	/** Ports by the name of their setting. */
	readonly ports: ReadonlyMap<string, number>;
	readonly log: EngineOptions["log"] | undefined;
	readonly logLevel: LogLevel;
}

/** The uuid that a server gave itself when it first started. */
function serverUuid(folder: string): string {
	const file = join(folder, "uuid");
	if (existsSync(file)) return readFileSync(file, "utf8").trim();
	const uuid = randomUuid();
	writeFileSync(file, uuid);
	return uuid;
}

/** Settings in a section of the configuration, without those that do not exist. */
function settingsIn(config: Configuration, section: string, exists: (name: string) => unknown, log: EngineOptions["log"]) {
	return config.keys(section).flatMap((name): [string, string][] => {
		if (exists(name)) return [[name, encodeUtf8(config.string(`${section}.${name}`))]];
		log?.("warning", "Settings", encodeUtf8(`Unknown setting ${section}.${name}, skipping`));
		return [];
	});
}

/** The settings of the server itself: views, alerts, tasks and mutations have them. A profile comes before what is set for all. */
function readSettings(config: Configuration, access: AccessControl, log: EngineOptions["log"]): Record<string, string> {
	const forAll = settingsIn(config, "settings.global", settingInfo, log);
	return Object.fromEntries([...forAll, ...access.settingsOf(config.string("system_profile") || undefined)]);
}

/** What the configuration says for all streams. */
function readStreamSettings(config: Configuration, log: EngineOptions["log"]): SettingChange[] {
	return settingsIn(config, "settings.stream", mergeTreeSettingInfo, log).map(([name, value]) => ({
		name,
		value: { type: "string", value },
	}));
}

/** How often the states of queries are saved and how long they are kept. */
function readCheckpointLimits(config: Configuration): Partial<CheckpointLimits> {
	const names = {
		wanted: "interval",
		interval: "min_interval",
		lightInterval: "light_state_interval",
		heavyInterval: "heavy_state_interval",
		heavySize: "heavy_state_size_threshold",
		unusedTime: "last_access_ttl",
		unusedCheck: "last_access_check_interval",
	} satisfies Record<keyof CheckpointLimits, string>;
	const limits: { -readonly [name in keyof CheckpointLimits]?: number } = {};
	for (const [name, key] of Object.entries(names) as [keyof CheckpointLimits, string][]) {
		const value = config.get(`query_state_checkpoint.${key}`);
		if (value !== undefined) limits[name] = Number(value);
	}
	return limits;
}

/** Limits of the logs of streams. A 0 stands for what is usual. */
function readStreamLogs(config: Configuration): Partial<LogOptions> {
	const names = {
		segmentSize: "segment_size",
		maxEntrySize: "max_entry_size",
		retentionSize: "retention_size",
		retentionMs: "retention_ms",
		minSizeToKeep: "min_size_to_keep",
		indexIntervalBytes: "index_interval_bytes",
		cacheEntries: "cache_max_cached_entries_per_shard",
		cacheBytes: "cache_max_cached_bytes_per_shard",
	} satisfies Partial<Record<keyof LogOptions, string>>;
	const limits: Partial<LogOptions> = {};
	for (const [option, name] of Object.entries(names) as [keyof typeof names, string][]) {
		limits[option] = config.number(`data.datastore.log.${name}`) || defaultLogOptions[option];
	}
	return limits;
}

/** Where the server writes its messages, by the names of the streams that read them. */
function logFilesIn(config: Configuration): Map<string, string> {
	const files = { proton_log: config.string("logger.log"), proton_err_log: config.string("logger.errorlog") };
	return new Map(Object.entries(files).flatMap(([name, file]) => (file === "" ? [] : [[name, encodeUtf8(file)]])));
}

/** The file that says who may do what; the configuration itself if it does not name another. */
export function usersFile(config: Configuration, configPath = ""): string {
	const file = config.get("user_directories.users_xml.path") || config.get("users_config");
	if (!file) return configPath;
	return isAbsolute(file) || configPath === "" ? file : join(dirname(configPath), file);
}

export function readUsers(config: Configuration, file: string): Configuration {
	const hasOwn = config.has("user_directories.users_xml.path") || config.has("users_config");
	return hasOwn ? new Configuration(loadConfig(file)) : config;
}

export function openDatabase({ config, live, configPath, displayName, ports, log, logLevel }: DatabaseOptions): LocalEngine {
	const data = resolve(config.string("path", "./proton-data/"));
	const host = new NodeHost({ usualTls: (server) => outgoingTls(config, server) });
	const userFiles = resolve(config.string("user_files_path", join(data, "user_files")));
	const timeZone = config.string("timezone") || "Etc/UTC";
	setServerTimeZone(timeZone);
	const files = DiskFiles.alone(data);
	mkdirSync(userFiles, { recursive: true });
	const folder = (key: string): Files | undefined => {
		const path = config.string(key);
		return path === "" ? undefined : new DiskFiles(resolve(path));
	};
	const checkpointFiles = folder("query_state_checkpoint.path");
	const schemaFiles = folder("format_schema_path");
	const usersPath = usersFile(config, configPath);
	const queryLog = readQueryLog(config);
	setMasks(readMasks(config));
	const tcpPort = ports.get("tcp.port") ?? ports.get("tcp_secure.port");
	try {
		const access = new AccessControl({ files, config, users: readUsers(config, usersPath), usersPath, network: nodeNetwork, timeZone });
		return new LocalEngine({
			files,
			disks: {
				open: (path) => new DiskFiles(path),
				configuration: config.section("storage_configuration")?.root,
				streamPolicy: encodeUtf8(config.string("default_tier_storage_policy_historical")),
				customFolder: config.string("custom_local_disks_base_directory") || `${join(data, "disks")}/`,
			},
			userFiles: { files: new DiskFiles("/"), root: "", folder: userFiles },
			temporary: {
				files: new DiskFiles(resolve(config.string("tmp_path") || join(data, "tmp"))),
				policy: encodeUtf8(config.string("tmp_policy")),
				cache: encodeUtf8(config.string("temporary_data_in_cache")),
				limit: config.number("max_temporary_data_on_disk_size"),
			},
			stateFiles: new DiskFiles(resolve(config.string("query_state_spill_path") || join(data, "query_states_spilled"))),
			knownSchemas: {
				file: config.number("schema_inference_cache_max_elements_for_file", 4096),
				url: config.number("schema_inference_cache_max_elements_for_url", 4096),
			},
			web: { fetch: configuredFetch(config, host), streamsBodies: true, allows: (url) => live.allows(url) },
			remotes: new NativeRemotes({ config }),
			merges: new MergeThreads({ queries: { most: config.number("node.query_threads", usualQueryThreads) } }),
			host,
			scripts: new NodeScripts(resolve(config.string("user_scripts_path", join(data, "user_scripts")))),
			userFunctions: {
				enabled: { javascript: config.bool("enable_javascript_udf", true), python: config.bool("enable_python_udf", true) },
				pythonFolder: resolve(data, "python"),
			},
			dictionaries: {
				files: new ConfiguredDictionaries(config),
				loadsAtOnce: () => !config.bool("dictionaries_lazy_load", true),
			},
			streamLogs: readStreamLogs(config),
			checkpointLimits: readCheckpointLimits(config),
			...(checkpointFiles && { checkpointFiles }),
			...(schemaFiles && { schemaFiles }),
			...(queryLog && { queryLog }),
			streamSettings: readStreamSettings(config, log),
			settings: readSettings(config, access, log),
			serverSettings: live.serverSettings,
			memoryLimits: live.memoryLimits,
			defaultDatabase: encodeUtf8(config.string("default_database", "default")),
			timeZone,
			facts: {
				hostName: encodeUtf8(hostname()),
				displayName,
				uuid: serverUuid(data),
				ports,
				...(tcpPort !== undefined && { tcpPort }),
				macros: live.macros,
				logFiles: logFilesIn(config),
			},
			access,
			logLevel,
			...(log && { log }),
		});
	} catch (error) {
		files.close();
		throw error;
	}
}
