import type { AccessControl, QueryQuota } from "../access/access-control.ts";
import type { Alerts } from "../alerts/alerts.ts";
import type { Value } from "../columns/index.ts";
import type { Block } from "../common/block.ts";
import { type ErrorCounts, EventCounters } from "../common/counters.ts";
import { DbError } from "../common/errors.ts";
import type { Loggers } from "../common/loggers.ts";
import type { MemoryLimits } from "../common/memory-limit.ts";
import type { Settings } from "../common/settings.ts";
import type { Host } from "../connectors/host.ts";
import type { DictionaryLoader } from "../dictionaries/loader.ts";
import type { RemoteDatabases } from "../dictionaries/sources/remote.ts";
import type { FunctionContext, FunctionServices } from "../functions/function.ts";
import type { QueryOrigin } from "../functions/misc/server.ts";
import type { SettingChange, Statement } from "../parser/ast.ts";
import type { Catalog } from "../storage/catalog.ts";
import type { Disks } from "../storage/disks/disks.ts";
import type { Files } from "../storage/files.ts";
import type { WebAccess } from "../storage/http.ts";
import type { MergeRunner } from "../storage/mergetree/merge-runner.ts";
import type { PartEvent } from "../storage/mergetree/part-log.ts";
import type { NamedCollections } from "../storage/named-collections.ts";
import type { LogStore } from "../storage/nativelog/log-store.ts";
import type { SchemaCache } from "../storage/schema-cache.ts";
import type { Scripts } from "../storage/scripts.ts";
import type { Table, TableId } from "../storage/table.ts";
import type { TemporaryStorage } from "../storage/temporary-data.ts";
import type { UserFiles } from "../storage/user-files.ts";
import type { CheckpointCoordinator } from "../streaming/checkpoints/index.ts";
import type { Tasks } from "../tasks/tasks.ts";
import type { UserFunctionStore } from "../udf/store.ts";
import type { Stage } from "./query.ts";
import type { ParameterValue } from "./rewrite/parameters.ts";
import type { TimeRange } from "./time-range.ts";

/** Counts what a query has done so far; sent to clients while it runs. */
export class Progress {
	readRows = 0;
	readBytes = 0;
	totalRowsToRead = 0;
	writtenRows = 0;
	writtenBytes = 0;
	resultRows = 0;
	resultBytes = 0;
}

/** Work that goes on beside queries: merges, flushes, materialized views, tasks. */
export interface Background {
	/** Runs `work` in `milliseconds` or later. The returned function calls it off. */
	schedule(work: () => void | Promise<void>, milliseconds: number, name: string): () => void;
	/** Calls everything off and waits for what is running. */
	stop(): Promise<void>;
}

/** Logs in the database `system` that any part of the engine can add rows to. */
export type SystemLogName = "mat_view_dlq" | "introspection_state_log" | "stream_metric_log";

/** Hears what a query does, for the log of queries. */
export interface QueryRecord {
	/** The query reads columns of a table. */
	read(table: TableId, columns: readonly string[]): void;
	/** Its result goes out in this format. */
	useFormat(name: string): void;
	/** It is planned and begins to run. Only the first call counts. */
	start(): void;
	end(error: unknown, isListed: boolean): void;
}

/** What one database server, or one embedded database, shares among all of its sessions. */
export interface Engine {
	readonly files: Files;
	/** The disks and policies for the data of tables. */
	readonly disks: Disks;
	/** Files for what queries cannot keep in memory. Absent if they have to keep it there. */
	readonly temporary?: TemporaryStorage | undefined;
	/** The folder for states of queries over streams that were not used for a while. Absent if they stay in memory. */
	readonly stateFiles?: Files | undefined;
	/** What the engine `File` and the function `file` may use. */
	readonly userFiles: UserFiles;
	/** Columns of files and addresses that were found in their data. */
	readonly schemas: { readonly file: SchemaCache; readonly url: SchemaCache };
	/** What the engine `URL` and the function `url` may use. Absent if queries must not ask other servers. */
	readonly web?: WebAccess | undefined;
	/** What external streams and tables use. Absent if there is no network and no disk. */
	readonly host?: Host | undefined;
	/** Lets dictionaries read other databases. Absent if they must not. */
	readonly remotes?: RemoteDatabases | undefined;
	/** The dictionaries of the catalog, by the uuid of their tables. */
	readonly dictionaries: DictionaryLoader;
	readonly namedCollections: NamedCollections;
	/** What `CREATE FUNCTION` has made. */
	readonly userFunctions: UserFunctionStore;
	/** What the engine `Executable` may run. Absent if queries must not run programs. */
	readonly scripts?: Scripts | undefined;
	readonly catalog: Catalog;
	/** The logs of streams, which take new rows first. */
	readonly logs: LogStore;
	/** Does the work of merges. */
	readonly merges: MergeRunner;
	/** The states of queries that can go on after a restart. */
	readonly checkpoints: CheckpointCoordinator;
	/** Settings that new sessions start with. */
	readonly settings: Settings;
	readonly background: Background;
	readonly services: FunctionServices;
	/** Absent if everybody may do everything. */
	readonly access?: AccessControl | undefined;
	/** A session of a user; throws if the password is wrong. Absent if there are no passwords. */
	logIn?(user: string, password: string): Promise<Session>;
	/** Name of the time zone of the server. */
	readonly timeZone: string;
	/** Queries that run now, by their id. */
	readonly queries: Map<string, QueryContext>;
	/** What all queries have done since the start. */
	readonly counters: EventCounters;
	/** How many clients are connected to a server, by the metric in `system.metrics` that counts them. */
	readonly connections: Map<string, number>;
	/** The errors that queries have ended with. */
	readonly errors: ErrorCounts;
	/** Milliseconds since 1970. */
	readonly startTime: number;
	readonly macros: ReadonlyMap<string, string>;
	/** What the configuration says about the server, by the names in `system.server_settings`. Absent if there is no configuration. */
	readonly serverSettings?: ReadonlyMap<string, string> | undefined;
	/** What a server allows its queries and merges. Absent if they may take all memory. */
	readonly memoryLimits?: MemoryLimits | undefined;
	/** The database in which sessions begin. */
	readonly defaultDatabase: string;
	/** The folder with the schemas of formats. */
	readonly schemaFiles: Files;
	/** Settings that all streams and tables with parts start with, from the configuration of the server. */
	readonly streamSettings?: readonly SettingChange[] | undefined;
	/** Hears of everything that happens to the parts of tables. */
	partLog?: ((event: PartEvent) => void) | undefined;
	/** Writes what the logs have collected into their tables. */
	flushLogs?(): Promise<void>;
	/** What `CREATE TASK` has made. */
	readonly tasks: Tasks;
	/** What `CREATE ALERT` has made. */
	readonly alerts: Alerts;
	/** Absent if nobody wants to know what queries have done. */
	readonly queryLog?: { follow(statement: Statement, context: QueryContext): QueryRecord } | undefined;
	/** Takes a row for a log in the database `system`, by the names of its columns. */
	addToLog?(name: SystemLogName, row: Readonly<Record<string, Value>>): void;
	/** Which messages {@link log} passes on. */
	readonly loggers?: Loggers;
	log(level: "error" | "warning" | "information" | "debug" | "trace", source: string, message: string): void;
}

export interface ClientInfo {
	readonly interface: "tcp" | "http" | "postgres" | "embedded" | "background";
	readonly address?: string;
	readonly port?: number;
	readonly osUser?: string;
	readonly hostName?: string;
	readonly clientName?: string;
	readonly version?: readonly [major: number, minor: number, patch: number];
	/** Revision of the native protocol that both sides understand. */
	readonly revision?: number;
	readonly httpMethod?: "get" | "post";
	readonly httpUserAgent?: string;
	readonly httpReferer?: string;
	/** The header `X-Forwarded-For`. */
	readonly forwardedFor?: string;
	readonly quotaKey?: string;
}

/** What one client keeps between its queries. */
export class Session {
	readonly engine: Engine;
	readonly client: ClientInfo;
	settings: Settings;
	user: string;
	currentDatabase: string;
	/** The session ends with its query. */
	isPassing = false;
	/** `CREATE TEMPORARY TABLE` and data that came along with a query, by name. */
	readonly temporaryTables = new Map<string, Table>();
	/** `SET param_name = …` */
	readonly parameters = new Map<string, string>();

	constructor(engine: Engine, user = "default", client: ClientInfo = { interface: "embedded" }) {
		this.engine = engine;
		this.client = client;
		this.user = user;
		this.settings = engine.settings.clone();
		this.currentDatabase = engine.defaultDatabase;
	}

	/** Throws if there will be no later queries for which something could be kept. */
	checkKept(): void {
		if (this.isPassing) throw new DbError("THERE_IS_NO_SESSION", "There is no session or session context has expired");
	}
}

export interface QueryOptions {
	readonly queryId?: string;
	readonly settings?: Settings;
	readonly parameters?: ReadonlyMap<string, ParameterValue>;
	/** Not asked for by a client but by the engine itself. */
	readonly internal?: boolean;
	/** Bytes that follow the text of the query, for an `INSERT`. */
	readonly input?: AsyncIterable<Uint8Array>;
	/** `time_start` and `time_end` of a request. */
	readonly timeRange?: TimeRange | undefined;
	/** How far a `SELECT` is computed for another server that does the rest; to its end if it is left out. */
	readonly stage?: Stage;
	/** Counts for another query too, which runs this one. */
	readonly progress?: Progress;
}

let counter = 0;

/** One query while it runs. Subqueries have contexts of their own, made with {@link child}, that share most of it. */
export class QueryContext implements FunctionContext {
	readonly engine: Engine;
	readonly session: Session;
	settings: Settings;
	queryId: string;
	/** True if the query goes on with the states of an earlier run, whatever its own settings say. */
	isRecovery = false;
	readonly queryStart: bigint;
	/** Values of `{name:type}`. */
	readonly parameters: ReadonlyMap<string, ParameterValue>;
	readonly storage: Map<string, unknown>;
	readonly progress: Progress;
	/** What the query does; it counts for the engine too. */
	readonly counters: EventCounters;
	readonly internal: boolean;
	readonly abort: AbortController;
	/** Results of scalar subqueries by the hash of their text. */
	readonly scalars: Map<string, Block>;
	/** Results of table functions, so that each runs once in a query. */
	readonly tableFunctions: Map<string, Table>;
	/** Identity of the current output block of a view with replay protection. Never inherited by subqueries. */
	viewBlockId: string | undefined;
	/** The table of the running INSERT and its columns. */
	insertTable: { readonly id: TableId; readonly columns?: readonly string[] } | undefined;
	/** The text of the query, a byte string. */
	text = "";
	readonly input: AsyncIterable<Uint8Array> | undefined;
	readonly timeRange: TimeRange | undefined;
	readonly stage: Stage | undefined;
	/** The query reads a stream that does not end. */
	isEndless = false;
	/** The query reads from other servers, which compute parts of it. */
	isDistributed = false;
	/** Where the query comes from, for functions like `connection_id` and `current_roles`. */
	origin: QueryOrigin | undefined;
	/** Counts what the query does for the quota of the user, if there is one. Only the context of the whole query has it. */
	quota: QueryQuota | undefined;
	/** The text as logs and lists of queries show it. */
	loggedText = "";
	/** Notes what the query does for the log of queries, if there is one. Only the context of the whole query has it. */
	record: QueryRecord | undefined;
	/** Milliseconds that functions like `sleep` want the query to rest. */
	restTime = 0;
	/** Makes the query rest once the running block is done. */
	readonly pause = (milliseconds: number): void => {
		this.root.restTime += milliseconds;
	};
	/** What has to be done before the query goes on. */
	readonly unsettled: Promise<unknown>[] = [];
	readonly settle = (work: Promise<unknown>): void => {
		this.root.unsettled.push(work);
	};
	/** Keeps the data of a table until the query is over, even if somebody drops it. */
	readonly use = (table: Table): void => {
		const { root } = this;
		if (!table.users.has(root)) root.hold(() => table.users.add(root));
	};
	/** 0 for the query itself. */
	readonly depth: number;
	readonly #parent: QueryContext | undefined;
	readonly #closers: ((reason?: unknown) => void)[] = [];
	/** Lets go of what the query holds. Only there while somebody is going to call {@link finish}. */
	#held: Set<() => void> | undefined;
	/** Has something closed when the query ends or is cancelled. */
	readonly onEnd = (close: (reason?: unknown) => void): void => {
		const { root } = this;
		if (root.#closers.push(close) > 1) return;
		const { signal } = root.abort;
		if (signal.aborted) root.end(signal.reason);
		else signal.addEventListener("abort", () => root.end(signal.reason), { once: true });
	};

	constructor(session: Session, options: QueryOptions = {}, parent?: QueryContext) {
		this.engine = session.engine;
		this.session = session;
		this.settings = options.settings ?? parent?.settings.clone() ?? session.settings.clone();
		this.queryId = options.queryId ?? parent?.queryId ?? `query-${++counter}`;
		this.queryStart = parent?.queryStart ?? now();
		this.parameters = options.parameters ?? parent?.parameters ?? session.parameters;
		this.storage = parent?.storage ?? new Map();
		this.progress = options.progress ?? parent?.progress ?? new Progress();
		this.counters = parent?.counters ?? new EventCounters(session.engine.counters);
		this.internal = options.internal ?? parent?.internal ?? false;
		this.abort = parent?.abort ?? new AbortController();
		this.scalars = parent?.scalars ?? new Map();
		this.tableFunctions = parent?.tableFunctions ?? new Map();
		this.insertTable = parent?.insertTable;
		this.text = parent?.text ?? "";
		this.origin = parent?.origin;
		this.input = options.input;
		this.timeRange = options.timeRange;
		this.stage = options.stage ?? parent?.stage;
		this.depth = parent ? parent.depth + 1 : 0;
		this.#parent = parent;
	}

	/** The context of a subquery. Settings are copied, so the subquery can change them. */
	child(settings?: Settings): QueryContext {
		return new QueryContext(this.session, settings ? { settings } : {}, this);
	}

	/** Runs a query of `RECOVER FROM …` in the place of this one, under the id of that one. */
	recover(queryId: string, text: string): void {
		this.queryId = queryId;
		this.text = text;
		this.isRecovery = true;
	}

	/** The context of the whole query. */
	get root(): QueryContext {
		return this.#parent?.root ?? this;
	}

	get catalog(): Catalog {
		return this.engine.catalog;
	}

	get services(): FunctionServices {
		return this.engine.services;
	}

	get currentDatabase(): string {
		return this.session.currentDatabase;
	}

	get currentUser(): string {
		return this.session.user;
	}

	/** `session_timezone`, or that of the server. */
	get timeZone(): string {
		return this.settings.string("session_timezone") || this.engine.timeZone;
	}

	/** Closes what {@link onEnd} was told of. */
	end(reason?: unknown): void {
		for (const close of this.root.#closers.splice(0)) close(reason);
	}

	/** Says that {@link finish} is going to be called, so that the query can hold on to things until then. */
	begin(): void {
		this.root.#held ??= new Set();
	}

	get hasBegun(): boolean {
		return this.root.#held !== undefined;
	}

	/** Takes something that the query needs, and gives it back when the query is over. The returned function does so earlier. */
	hold(take: () => () => void): (() => void) | undefined {
		const held = this.root.#held;
		if (!held) return undefined;
		const give = take();
		const release = (): void => {
			if (held.delete(release)) give();
		};
		held.add(release);
		return release;
	}

	/** Called when the query is over and nothing of it runs any more. */
	finish(reason?: unknown): void {
		const { root } = this;
		root.end(reason);
		const held = root.#held;
		root.#held = undefined;
		for (const release of held ?? []) release();
	}

	get cancelled(): boolean {
		return this.abort.signal.aborted;
	}

	/** Throws unless the user has a right such as `demangle` on the whole server. */
	checkRight(name: string): void {
		this.engine.access?.check(this, { rights: name });
	}

	/** Throws if the query was cancelled or ran out of time. */
	checkCancelled(): void {
		if (!this.abort.signal.aborted) return;
		const { reason } = this.abort.signal;
		throw reason instanceof DbError ? reason : new DbError("QUERY_WAS_CANCELLED", "Query was cancelled");
	}
}

const origin = BigInt(Math.round(performance.timeOrigin * 1000)) * 1000n;

/** Nanoseconds since 1970, as exactly as the platform has them. */
export function now(): bigint {
	return origin + BigInt(Math.round(performance.now() * 1e6));
}
