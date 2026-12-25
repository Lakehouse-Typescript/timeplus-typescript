import "./aggregates/index.ts";
import "./alerts/index.ts";
import "./dictionaries/index.ts";
import "./functions/arrays/index.ts";
import "./functions/core/index.ts";
import "./functions/dates/index.ts";
import "./functions/hashing/index.ts";
import "./functions/json/index.ts";
import "./functions/misc/index.ts";
import "./functions/numbers/index.ts";
import "./functions/text/index.ts";
import "./formats/foreign-formats.ts";
import "./formats/inputs.ts";
import "./formats/outputs.ts";
import "./interpreter/statements/index.ts";
import "./storage/engines/buffer.ts";
import "./storage/engines/distributed.ts";
import "./storage/engines/executable.ts";
import "./storage/engines/external-database.ts";
import "./storage/engines/external-stream.ts";
import "./storage/engines/external-table.ts";
import "./storage/engines/file.ts";
import "./storage/engines/generate-random.ts";
import "./storage/engines/join.ts";
import "./storage/engines/join-get.ts";
import "./storage/engines/materialized-view.ts";
import "./storage/engines/memory.ts";
import "./storage/engines/merge-tree.ts";
import "./storage/engines/null.ts";
import "./storage/engines/random.ts";
import "./storage/engines/set.ts";
import "./storage/engines/url.ts";
import "./storage/engines/stream.ts";
import "./storage/engines/view.ts";
import "./storage/table-functions/executable.ts";
import "./storage/table-functions/file.ts";
import "./storage/table-functions/generate-random.ts";
import "./storage/table-functions/input.ts";
import "./storage/table-functions/python.ts";
import "./storage/table-functions/remote.ts";
import "./storage/table-functions/simple.ts";
import "./storage/table-functions/streaming.ts";
import "./storage/table-functions/url.ts";
import "./storage/view.ts";
import "./tasks/index.ts";
import type { AccessControl } from "./access/access-control.ts";
import { Alerts } from "./alerts/alerts.ts";
import { ErrorCounts, EventCounters } from "./common/counters.ts";
import { Loggers, type LogLevel } from "./common/loggers.ts";
import type { MemoryLimits } from "./common/memory-limit.ts";
import { Settings } from "./common/settings.ts";
import type { Host } from "./connectors/host.ts";
import { DictionaryDatabase } from "./dictionaries/database.ts";
import { DictionaryLoader, type DictionaryOptions } from "./dictionaries/loader.ts";
import type { RemoteDatabases } from "./dictionaries/sources/remote.ts";
import type { FunctionServices } from "./functions/function.ts";
import { fullHostName, type ServerFacts } from "./functions/misc/server.ts";
import { type Background, type Engine, QueryContext, Session, type SystemLogName } from "./interpreter/context.ts";
import { loadTables, removeLeftovers } from "./interpreter/statements/load.ts";
import type { SettingChange } from "./parser/ast.ts";
import { databaseDefinition } from "./storage/catalog.ts";
import { type DiskAccess, Disks } from "./storage/disks/disks.ts";
import { FolderFiles } from "./storage/disks/folder-files.ts";
import { tablesOfPolicy } from "./storage/disks/users.ts";
import { databaseMakers } from "./storage/external/database.ts";
import type { Files } from "./storage/files.ts";
import { MemoryFiles } from "./storage/files.ts";
import { newFormatServices } from "./storage/format-services.ts";
import type { WebAccess } from "./storage/http.ts";
import { LocalCatalog } from "./storage/local-catalog.ts";
import { type MergeRunner, mergesHere } from "./storage/mergetree/merge-runner.ts";
import type { PartEvent } from "./storage/mergetree/part-log.ts";
import { NamedCollections } from "./storage/named-collections.ts";
import type { LogOptions } from "./storage/nativelog/log.ts";
import { LogStore } from "./storage/nativelog/log-store.ts";
import { SchemaCache } from "./storage/schema-cache.ts";
import type { Scripts } from "./storage/scripts.ts";
import { systemTables } from "./storage/system/index.ts";
import { countPart, PartLog } from "./storage/system/part-log.ts";
import { QueryLog, type QueryLogOptions } from "./storage/system/query-log.ts";
import { schemaViews, storedTables } from "./storage/system/stored.ts";
import { type LogRow, SystemLog } from "./storage/system/system-log.ts";
import { TemporaryStorage, type TemporaryStorageOptions } from "./storage/temporary-data.ts";
import { defaultUserFiles, type UserFiles, userFileFacts } from "./storage/user-files.ts";
import { CheckpointCoordinator, type CheckpointLimits } from "./streaming/checkpoints/index.ts";
import { Tasks } from "./tasks/tasks.ts";
import type { CodeOptions } from "./udf/code.ts";
import { dictionaryAnswers } from "./udf/dictionaries.ts";
import { UserFunctionStore } from "./udf/store.ts";

class TimerBackground implements Background {
	readonly #timers = new Set<ReturnType<typeof setTimeout>>();
	readonly #running = new Set<Promise<void>>();
	readonly #fail: (name: string, error: unknown) => void;

	constructor(fail: (name: string, error: unknown) => void) {
		this.#fail = fail;
	}

	schedule(work: () => void | Promise<void>, milliseconds: number, name: string): () => void {
		const timer = setTimeout(async () => {
			this.#timers.delete(timer);
			const running = (async () => work())().catch((error) => this.#fail(name, error));
			this.#running.add(running);
			await running;
			this.#running.delete(running);
		}, milliseconds);
		// A process with nothing else to do may end.
		(timer as { unref?(): void }).unref?.();
		this.#timers.add(timer);
		return () => {
			clearTimeout(timer);
			this.#timers.delete(timer);
		};
	}

	async stop(): Promise<void> {
		for (const timer of this.#timers) clearTimeout(timer);
		this.#timers.clear();
		await Promise.all(this.#running);
	}
}

export interface EngineOptions {
	/** Where data is kept; in memory if it is left out. */
	readonly files?: Files;
	/** Which other disks there are and may be made. */
	readonly disks?: DiskAccess;
	/** The files that queries may read and write; the folder `user_files` beside the data if it is left out. */
	readonly userFiles?: UserFiles;
	/** The folder with the schemas of formats; `format_schemas` beside the data if it is left out. */
	readonly schemaFiles?: Files;
	/** Where queries put what they cannot keep in memory; they keep all if it is left out. */
	readonly temporary?: TemporaryStorageOptions;
	/** Where queries over streams with hybrid tables put what was not used for a while. It stays in memory if this is left out. */
	readonly stateFiles?: Files;
	/** Of how many files and addresses the columns that were found in them are remembered. */
	readonly knownSchemas?: { readonly file?: number; readonly url?: number };
	/** Lets queries ask other servers. */
	readonly web?: WebAccess;
	/** Lets external streams and tables use the network and the files of the machine. */
	readonly host?: Host;
	/** Lets queries run programs. */
	readonly scripts?: Scripts;
	/** Which languages functions may be written in. */
	readonly userFunctions?: Pick<CodeOptions, "enabled" | "python" | "pythonFolder">;
	/** Dictionaries that no query made, and when dictionaries are loaded. */
	readonly dictionaries?: DictionaryOptions;
	/** Lets dictionaries read from other databases. */
	readonly remotes?: RemoteDatabases;
	/** How large and old the logs of streams get, where a stream does not say it itself. */
	readonly streamLogs?: Partial<LogOptions>;
	/** Does the work of merges, if that is not to be the thread of the engine. */
	readonly merges?: MergeRunner;
	/** How often the states of queries are saved and how long they are kept. */
	readonly checkpointLimits?: Partial<CheckpointLimits>;
	/** The folder with these states; `checkpoint` beside the data if it is left out. */
	readonly checkpointFiles?: Files;
	/** Settings that every session starts with. */
	readonly settings?: Readonly<Record<string, string | number | boolean>>;
	/** Settings of the server, by the names in `system.server_settings`. */
	readonly serverSettings?: ReadonlyMap<string, string>;
	/** What queries and merges may take; all if it is left out. */
	readonly memoryLimits?: MemoryLimits;
	/** Writes down what queries have done. Without it there is no `system.query_log`. */
	readonly queryLog?: QueryLogOptions;
	/** Settings that all streams and tables with parts start with. */
	readonly streamSettings?: readonly SettingChange[];
	/** The database in which sessions begin. It is made if it is not there. */
	readonly defaultDatabase?: string;
	readonly timeZone?: string;
	/** Knows users and what they may do. Without it everybody may do everything. */
	readonly access?: AccessControl;
	/** What functions can tell about the server around the engine. */
	readonly facts?: ServerFacts;
	readonly log?: Engine["log"];
	/** The least important messages that `log` gets; all if absent. */
	readonly logLevel?: LogLevel;
}

/** One database with its streams, settings and running queries. */
export class LocalEngine implements Engine {
	readonly files: Files;
	readonly disks: Disks;
	readonly userFiles: UserFiles;
	readonly schemaFiles: Files;
	readonly temporary: TemporaryStorage | undefined;
	readonly stateFiles: Files | undefined;
	readonly defaultDatabase: string;
	readonly schemas: Engine["schemas"];
	readonly web: WebAccess | undefined;
	readonly host: Host | undefined;
	readonly scripts: Scripts | undefined;
	readonly remotes: RemoteDatabases | undefined;
	readonly logIn: Engine["logIn"];
	readonly dictionaries: DictionaryLoader;
	readonly namedCollections: NamedCollections;
	readonly userFunctions: UserFunctionStore;
	readonly catalog: LocalCatalog;
	readonly logs: LogStore;
	readonly merges: MergeRunner;
	readonly checkpoints: CheckpointCoordinator;
	readonly tasks: Tasks;
	readonly alerts: Alerts;
	readonly settings: Settings;
	readonly background: Background;
	readonly services: FunctionServices;
	readonly access: AccessControl | undefined;
	readonly timeZone: string;
	readonly queries = new Map<string, QueryContext>();
	readonly counters = new EventCounters();
	readonly connections = new Map<string, number>();
	readonly errors = new ErrorCounts();
	readonly startTime = Date.now();
	readonly macros: ReadonlyMap<string, string>;
	readonly serverSettings: ReadonlyMap<string, string> | undefined;
	readonly memoryLimits: MemoryLimits | undefined;
	readonly streamSettings: readonly SettingChange[] | undefined;
	readonly loggers: Loggers;
	readonly log: Engine["log"];
	readonly queryLog: QueryLog | undefined;
	readonly #partLog = new PartLog(this);
	readonly #logs: Readonly<Record<SystemLogName, SystemLog>> = {
		mat_view_dlq: new SystemLog(this, "mat_view_dlq", 5000),
		introspection_state_log: new SystemLog(this, "introspection_state_log", 5000),
		stream_metric_log: new SystemLog(this, "stream_metric_log", 5000),
	};
	readonly #systemLogs: SystemLog[] = [this.#partLog, ...Object.values(this.#logs)];

	constructor(options: EngineOptions = {}) {
		this.files = options.files ?? new MemoryFiles();
		this.userFiles = options.userFiles ?? defaultUserFiles(this.files);
		this.schemas = { file: new SchemaCache(options.knownSchemas?.file), url: new SchemaCache(options.knownSchemas?.url) };
		this.web = options.web;
		this.host = options.host;
		this.scripts = options.scripts;
		this.remotes = options.remotes;
		this.namedCollections = new NamedCollections(this.files);
		this.dictionaries = new DictionaryLoader(this, options.dictionaries);
		this.disks = new Disks({
			...options.disks,
			files: this.files,
			collections: this.namedCollections,
			web: this.web,
			host: this.host,
			hostName: fullHostName(options.facts ?? {}),
			macros: options.facts?.macros ?? new Map(),
			usersOf: (policy) => tablesOfPolicy(this.catalog, policy),
			log: (level, message) => this.log(level, "Disks", message),
		});
		const code: CodeOptions = {
			python: () => this.scripts?.python,
			collection: (name) => this.namedCollections.find(name),
			...options.userFunctions,
			answers: (tellsMissing) => dictionaryAnswers(this, tellsMissing),
			log: (source, message) => this.log("information", source, message),
		};
		this.userFunctions = new UserFunctionStore(this.files, code, { web: this.web, scripts: this.scripts });
		this.defaultDatabase = options.defaultDatabase ?? "default";
		this.schemaFiles = options.schemaFiles ?? new FolderFiles(this.files, "format_schemas");
		this.settings = new Settings();
		this.settings.services = newFormatServices(this);
		for (const [name, value] of Object.entries(options.settings ?? {})) {
			this.settings.set(name, typeof value === "boolean" ? (value ? "1" : "0") : String(value));
		}
		this.macros = options.facts?.macros ?? new Map();
		this.serverSettings = options.serverSettings;
		this.memoryLimits = options.memoryLimits;
		this.streamSettings = options.streamSettings;
		this.services = {
			server: { startTime: this.startTime, macros: this.macros, ...userFileFacts(this.userFiles), ...options.facts },
			userFunctions: this.userFunctions,
		};
		const { access } = options;
		this.access = access;
		this.logIn =
			access &&
			((user, password) => access.logIn(this, user, { kind: "password", password }, { interface: "embedded", address: "127.0.0.1" }));
		this.timeZone = options.timeZone ?? "UTC";
		const { log, logLevel } = options;
		this.loggers = new Loggers(logLevel);
		this.log = (level, source, message) => {
			if (this.loggers.isOn(level, source)) log?.(level, source, message);
		};
		this.temporary = options.temporary && new TemporaryStorage(options.temporary, this.log);
		this.stateFiles = options.stateFiles;
		this.background = new TimerBackground((name, error) => this.log("error", name, String(error)));
		this.logs = new LogStore({
			files: this.files,
			background: this.background,
			defaults: options.streamLogs,
			log: (level, message) => this.log(level, "LogStore", message),
		});
		this.merges = options.merges ?? mergesHere;
		this.checkpoints = new CheckpointCoordinator(this, { files: options.checkpointFiles, limits: options.checkpointLimits });
		this.tasks = new Tasks(this);
		this.alerts = new Alerts(this);
		this.catalog = new LocalCatalog(this, {
			Dictionary: (definition) => new DictionaryDatabase(definition, this.dictionaries),
			...databaseMakers(this),
		});
		this.catalog.load();
		const builtIn = [...systemTables, ...storedTables(this)];
		if (options.queryLog) {
			this.queryLog = new QueryLog(this, options.queryLog);
			this.#systemLogs.push(this.queryLog);
			builtIn.push(this.queryLog.maker);
		}
		this.catalog.addBuiltIn(databaseDefinition("system"), builtIn);
		for (const name of ["INFORMATION_SCHEMA", "information_schema"] as const) {
			this.catalog.addBuiltIn(databaseDefinition(name, "Memory"), schemaViews(this, name));
		}
		const { defaultDatabase } = this;
		if (!this.catalog.database(defaultDatabase)) this.catalog.createDatabase(databaseDefinition(defaultDatabase));
	}

	/** Loads the tables that are in the files. */
	async start(): Promise<void> {
		await this.disks.load();
		this.temporary?.useDisks(this.disks);
		this.dictionaries.readFiles();
		const context = new QueryContext(new Session(this), { internal: true });
		for (const database of this.catalog.remote.values()) {
			await database.open?.(context, false).catch((error) => this.log("error", database.name, String(error)));
		}
		const known = await loadTables(this.catalog, context);
		this.logs.start(known);
		if (known) await removeLeftovers(this.catalog, context, known);
		this.dictionaries.start();
		this.checkpoints.start();
		this.alerts.start();
		this.tasks.start();
	}

	partLog(event: PartEvent): void {
		this.#partLog.record(event);
		countPart(event, this.counters);
	}

	addToLog(name: SystemLogName, row: LogRow): void {
		this.#logs[name].add(row);
	}

	async flushLogs(): Promise<void> {
		for (const log of this.#systemLogs) await log.flush();
	}

	/** Ends all work and writes down what is only in memory. */
	async stop(): Promise<void> {
		try {
			this.tasks.stop();
			await this.alerts.stop();
			await this.checkpoints.stop();
			if (this.files.root !== undefined && this.#systemLogs.some(({ hasRows }) => hasRows)) {
				// Without these rows the rest can still end as it should, for example if the disk is full.
				await this.flushLogs().catch((error) => this.log("error", "SystemLog", String(error)));
			}
			await this.catalog.shutdown();
			await this.merges.close();
			this.logs.stop();
			this.dictionaries.stop();
			await this.background.stop();
			await this.disks.settle();
			this.disks.close();
		} finally {
			this.files.close?.();
		}
	}
}
