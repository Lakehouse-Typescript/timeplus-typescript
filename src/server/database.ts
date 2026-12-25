import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { AccessControl } from "../access/access-control.ts";
import { NativeRemotes } from "../client/remotes.ts";
import { encodeUtf8 } from "../common/bstr.ts";
import type { LogLevel } from "../common/loggers.ts";
import { settingInfo } from "../common/settings.ts";
import { randomUuid } from "../common/uuid.ts";
import { NodeHost } from "../connectors/node-host.ts";
import { type EngineOptions, LocalEngine } from "../engine.ts";
import { DiskFiles } from "../storage/disk-files.ts";
import { defaultLogOptions, type LogOptions } from "../storage/nativelog/log.ts";
import { NodeScripts } from "../storage/node-scripts.ts";
import { serverSettings } from "../storage/system/lists.ts";
import { setServerTimeZone } from "../types/index.ts";
import { loadConfig } from "./config/load.ts";
import { Configuration } from "./config/node.ts";
import { nodeNetwork } from "./network.ts";

/** The database of a server that has one of its own, in the folder that the configuration names. */

export interface DatabaseOptions {
	readonly config: Configuration;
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

function globalSettings(config: Configuration): Record<string, string> {
	const settings: Record<string, string> = {};
	for (const name of config.keys("settings.global")) {
		if (settingInfo(name)) settings[name] = encodeUtf8(config.string(`settings.global.${name}`));
	}
	return settings;
}

/** Settings of the server that the configuration has. */
function readServerSettings(config: Configuration): ReadonlyMap<string, string> {
	const names = [...serverSettings.map(([name]) => name), "max_stream_size_to_drop"];
	return new Map(names.filter((name) => config.has(name)).map((name) => [name, encodeUtf8(config.string(name))]));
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

/** Reads who may do what from the file with the users. */
function readUsers(config: Configuration, configPath: string | undefined, files: DiskFiles, timeZone: string): AccessControl {
	const usersFile = config.get("user_directories.users_xml.path") ?? config.get("users_config");
	const beside = (path: string): string => (isAbsolute(path) || !configPath ? path : join(dirname(configPath), path));
	const usersPath = usersFile ? beside(usersFile) : (configPath ?? "");
	return new AccessControl({
		files,
		config,
		...(usersFile && existsSync(usersPath) && { users: new Configuration(loadConfig(usersPath)) }),
		usersPath,
		network: nodeNetwork,
		timeZone,
	});
}

export function openDatabase({ config, configPath, displayName, ports, log, logLevel }: DatabaseOptions): LocalEngine {
	const data = resolve(config.string("path", "./proton-data/"));
	const userFiles = resolve(config.string("user_files_path", join(data, "user_files")));
	const timeZone = config.string("timezone") || "Etc/UTC";
	setServerTimeZone(timeZone);
	const files = DiskFiles.alone(data);
	mkdirSync(userFiles, { recursive: true });
	const macros = config.keys("macros").map((name) => [encodeUtf8(name), encodeUtf8(config.string(`macros.${name}`))] as const);
	const tcpPort = ports.get("tcp.port") ?? ports.get("tcp_secure.port");
	try {
		return new LocalEngine({
			files,
			disks: {
				open: (path) => new DiskFiles(path),
				configuration: config.section("storage_configuration")?.root,
				streamPolicy: encodeUtf8(config.string("default_tier_storage_policy_historical")),
				customFolder: config.string("custom_local_disks_base_directory") || `${join(data, "disks")}/`,
			},
			userFiles: { files: new DiskFiles("/"), root: "", folder: userFiles },
			web: { fetch, streamsBodies: true },
			remotes: new NativeRemotes(),
			host: new NodeHost(),
			scripts: new NodeScripts(resolve(config.string("user_scripts_path", join(data, "user_scripts")))),
			userFunctions: {
				enabled: { javascript: config.bool("enable_javascript_udf", true), python: config.bool("enable_python_udf", true) },
				pythonFolder: resolve(data, "python"),
			},
			streamLogs: readStreamLogs(config),
			settings: globalSettings(config),
			serverSettings: readServerSettings(config),
			timeZone,
			facts: {
				hostName: encodeUtf8(hostname()),
				displayName,
				uuid: serverUuid(data),
				ports,
				...(tcpPort !== undefined && { tcpPort }),
				macros: new Map(macros),
			},
			access: readUsers(config, configPath, files, timeZone),
			logLevel,
			...(log && { log }),
		});
	} catch (error) {
		files.close();
		throw error;
	}
}
