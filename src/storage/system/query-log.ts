import { type DbError, toDbError } from "../../common/errors.ts";
import { REVISION } from "../../common/version.ts";
import { type Engine, now, type QueryContext, type QueryRecord } from "../../interpreter/context.ts";
import { addTargets, kindOf, type NamesOfQuery, namesOf, quotedTable, usedKinds } from "../../interpreter/names-of-statement.ts";
import type { Statement } from "../../parser/ast.ts";
import { backQuoteIfNeeded, formatNode, normalizedQueryHash } from "../../parser/index.ts";
import { withoutSecrets } from "../../parser/secrets.ts";
import { errorText } from "../../server/error-text.ts";
import type { TableId } from "../table.ts";
import { clientColumns } from "./running.ts";
import { type LogRow, SystemLog } from "./system-log.ts";
import type { SystemColumns } from "./system-table.ts";

/** What the configuration of a server says about `system.query_log`. */
export interface QueryLogOptions {
	readonly table: string;
	/** `ENGINE = …` and what follows it. */
	readonly storage: string;
	/** Rows wait at most so many milliseconds. */
	readonly interval: number;
}

const events = { start: 1, finish: 2, exception_before_start: 3, exception_while_processing: 4 } as const;

/** The values of `log_queries_min_type`. */
const leastEvents: Readonly<Record<string, number>> = {
	QUERY_START: events.start,
	QUERY_FINISH: events.finish,
	EXCEPTION_BEFORE_START: events.exception_before_start,
	EXCEPTION_WHILE_PROCESSING: events.exception_while_processing,
};

/** What a row is made of. */
interface LoggedEvent {
	readonly type: (typeof events)[keyof typeof events];
	readonly query: QueryContext;
	readonly text: string;
	readonly statement: Statement;
	/** Nanoseconds since 1970. */
	readonly time: bigint;
	readonly names: NamesOfQuery | undefined;
	readonly settings: ReadonlyMap<string, string> | undefined;
	/** The query has counted what it did. */
	readonly isCounted: boolean;
	readonly error: DbError | undefined;
	/** Where in the engine the error came up. */
	readonly stack: string;
}

const milliseconds = (time: bigint): number => Number(time / 1000000n);
const startOf = ({ query }: LoggedEvent): number => milliseconds(query.queryStart);
const microsecondsOfStart = ({ query }: LoggedEvent): bigint => query.queryStart / 1000n;
const sorted = (names: ReadonlySet<string> | undefined): readonly string[] => [...(names ?? [])].sort();

/** Numbers that are only there once the query has counted. */
const counted =
	(count: (query: QueryContext) => number) =>
	({ query, isCounted }: LoggedEvent): number =>
		isCounted ? count(query) : 0;

const texts = "array(low_cardinality(string))";

const startColumns: SystemColumns<LoggedEvent> = {
	initial_query_start_time: ["datetime", startOf],
	initial_query_start_time_microseconds: ["datetime64(6)", microsecondsOfStart],
};

const columns: SystemColumns<LoggedEvent> = {
	type: ["enum8('QueryStart' = 1, 'QueryFinish' = 2, 'ExceptionBeforeStart' = 3, 'ExceptionWhileProcessing' = 4)", ({ type }) => type],
	event_date: ["date", ({ time }) => milliseconds(time)],
	event_time: ["datetime", ({ time }) => milliseconds(time)],
	event_time_microseconds: ["datetime64(6)", ({ time }) => time / 1000n],
	query_start_time: ["datetime", startOf],
	query_start_time_microseconds: ["datetime64(6)", microsecondsOfStart],
	query_duration_ms: ["uint64", ({ time, query }) => milliseconds(time - query.queryStart)],
	read_rows: ["uint64", counted(({ progress }) => progress.readRows)],
	read_bytes: ["uint64", counted(({ progress }) => progress.readBytes)],
	written_rows: ["uint64", counted(({ progress }) => progress.writtenRows)],
	written_bytes: ["uint64", counted(({ progress }) => progress.writtenBytes)],
	result_rows: ["uint64", counted(({ progress }) => progress.resultRows)],
	result_bytes: ["uint64", counted(({ progress }) => progress.resultBytes)],
	memory_usage: ["uint64"],
	current_database: ["string", ({ query }) => query.currentDatabase],
	query: ["string", ({ text }) => text],
	formatted_query: [
		"string",
		({ query, statement }) =>
			query.settings.bool("log_formatted_queries") ? formatNode(withoutSecrets(statement) ?? statement, { multiline: true }) : "",
	],
	normalized_query_hash: ["uint64", ({ text }) => normalizedQueryHash(text)],
	query_kind: ["low_cardinality(string)", ({ statement, names }) => kindOf(statement) ?? (names ? "" : "None")],
	databases: [texts, ({ names }) => sorted(names?.databases)],
	tables: [texts, ({ names }) => sorted(names?.tables)],
	columns: [texts, ({ names }) => sorted(names?.columns)],
	projections: [texts],
	views: [texts],
	exception_code: ["int32", ({ error }) => error?.code],
	exception: ["string", ({ error }) => error && errorText(error)],
	stack_trace: ["string", ({ stack }) => stack],
	...Object.fromEntries(
		Object.entries(clientColumns as SystemColumns<QueryContext>).flatMap(([name, [type, get]]) => [
			...(name === "interface" ? Object.entries(startColumns) : []),
			[name, [type === "uint64" ? "uint32" : type, ({ query }: LoggedEvent) => get!(query, query)]] as const,
		]),
	),
	revision: ["uint32", () => REVISION],
	log_comment: ["string", ({ query: { settings } }) => settings.string("log_comment").slice(0, settings.number("max_query_size"))],
	thread_ids: ["array(uint64)"],
	ProfileEvents: [
		"map(string, uint64)",
		({ query, isCounted }) => new Map(isCounted && query.settings.bool("log_profile_events") ? [...query.counters] : []),
	],
	Settings: ["map(string, string)", ({ settings }) => settings ?? new Map()],
	...Object.fromEntries(
		usedKinds.map((kind) => [
			`used_${kind}`,
			["array(string)", ({ names, isCounted }: LoggedEvent) => sorted(isCounted ? names?.used[kind] : undefined)],
		]),
	),
	AsyncReadCounters: ["map(string, uint64)"],
};

const aliases = {
	"ProfileEvents.Names": "array(string) ALIAS map_keys(ProfileEvents)",
	"ProfileEvents.Values": "array(uint64) ALIAS map_values(ProfileEvents)",
	"Settings.Names": "array(string) ALIAS map_keys(Settings)",
	"Settings.Values": "array(string) ALIAS map_values(Settings)",
};

function definitionOf({ table, storage }: QueryLogOptions): string {
	const list = [...Object.entries(columns).map(([name, [type]]) => [name, type]), ...Object.entries(aliases)];
	const text = `CREATE STREAM system.${backQuoteIfNeeded(table)} (${list.map(([name, type]) => `\`${name}\` ${type}`).join(", ")}) ${storage}`;
	return /\bSETTINGS\b/i.test(storage) ? text : `${text} SETTINGS index_granularity = 8192`;
}

/** Collects what queries have done, and writes it into `system.query_log` from time to time. */
export class QueryLog extends SystemLog {
	constructor(engine: Engine, options: QueryLogOptions) {
		super(engine, options.table, options.interval, definitionOf(options));
	}

	follow(statement: Statement, context: QueryContext): QueryRecord {
		return new LoggedQuery(this, statement, context);
	}

	write(event: LoggedEvent): LogRow {
		return this.addItem(columns, event, event.query);
	}
}

/** Other statements may ask tables of the system, which the log does not tell. */
const readers: ReadonlySet<Statement["kind"]> = new Set(["union", "insert", "explain", "create"]);

/** Follows one query for the log. */
class LoggedQuery implements QueryRecord {
	readonly #log: QueryLog;
	readonly #context: QueryContext;
	readonly #statement: Statement;
	readonly #text: string;
	readonly #names: NamesOfQuery;
	#isWanted: boolean | undefined;
	#settings: ReadonlyMap<string, string> | undefined;
	#hasStarted = false;
	/** The row about the end. */
	#end: LogRow | undefined;

	constructor(log: QueryLog, statement: Statement, context: QueryContext) {
		this.#log = log;
		this.#context = context;
		this.#statement = statement;
		this.#text = context.loggedText;
		this.#names = namesOf(statement);
	}

	/** Adds a table that the query reads, and its columns. */
	read({ database, name }: TableId, names: readonly string[]): void {
		if (!readers.has(this.#statement.kind)) return;
		const table = quotedTable(database, name);
		this.#names.databases.add(backQuoteIfNeeded(database));
		this.#names.tables.add(table);
		for (const column of names) this.#names.columns.add(`${table}.${backQuoteIfNeeded(column)}`);
	}

	/** Adds the format of the result. */
	useFormat(name: string): void {
		this.#names.used.formats.add(name);
		// Rows that are there at once end the query before somebody writes them down.
		if (this.#end?.type === events.finish) this.#end.used_formats = [name];
	}

	start(): void {
		if (this.#hasStarted) return;
		this.#hasStarted = true;
		const { settings } = this.#context;
		addTargets(this.#statement, this.#context, this.#names);
		if (settings.bool("log_query_settings")) this.#settings = settings.orderedChanges();
		this.#write({ type: events.start, time: this.#context.queryStart });
	}

	/** `isCounted` is false for statements that are not in the list of running queries. */
	end(error: unknown, isCounted: boolean): void {
		const known = error === undefined ? undefined : toDbError(error);
		if (!known && !isCounted) return;
		const whileRunning = known ? events.exception_while_processing : events.finish;
		const stack = known && this.#context.settings.bool("calculate_text_stack_trace") ? (known.stack ?? "") : "";
		this.#end = this.#write({
			type: this.#hasStarted ? whileRunning : events.exception_before_start,
			error: known,
			isCounted: this.#hasStarted && isCounted,
			stack,
		});
	}

	#write(event: Pick<LoggedEvent, "type"> & Partial<LoggedEvent>): LogRow | undefined {
		const { settings } = this.#context;
		this.#isWanted ??= this.#wantsLog();
		if (!this.#isWanted || event.type < leastEvents[settings.string("log_queries_min_type")]!) return undefined;
		const time = event.time ?? now();
		const least = settings.number("log_queries_min_query_duration_ms");
		const isTimed = event.type === events.finish || event.type === events.exception_while_processing;
		if (least > 0 && !(isTimed && milliseconds(time - this.#context.queryStart) >= least)) return undefined;
		return this.#log.write({
			query: this.#context,
			text: this.#text,
			statement: this.#statement,
			names: this.#hasStarted ? this.#names : undefined,
			settings: this.#settings,
			isCounted: false,
			error: undefined,
			stack: "",
			...event,
			time,
		});
	}

	#wantsLog(): boolean {
		const { settings } = this.#context;
		if (!settings.bool("log_queries") || (this.#statement.kind === "insert" && !settings.bool("log_insert_query"))) return false;
		return Math.random() < settings.number("log_queries_probability");
	}
}
