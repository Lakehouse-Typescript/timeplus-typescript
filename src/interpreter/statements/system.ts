import { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { LogLevel } from "../../common/loggers.ts";
import type { AlterCommand, LiteralValue, SystemQuery } from "../../parser/ast.ts";
import { backQuote } from "../../parser/index.ts";
import { allTables, maySee, mergeTreesOf } from "../../storage/system/catalog-items.ts";
import type { ControlAction, Table } from "../../storage/table.ts";
import { types } from "../../types/index.ts";
import type { QueryContext } from "../context.ts";
import { executeStatement, registerStatement } from "../execute.ts";
import { nothing, rowsOf } from "./common.ts";

/** `SYSTEM …`: statements that steer the server and the work that its tables do by themselves. */

type MergeKind = "merges" | "ttl merges";

/** Functions that let the merges of a table go on, for those that were stopped. */
const stopped: Readonly<Record<MergeKind, WeakMap<Table, () => void>>> = { merges: new WeakMap(), "ttl merges": new WeakMap() };

/** The table that a statement names, without looking at temporary ones. */
function findTable({ database, table }: SystemQuery, { catalog, currentDatabase }: QueryContext): Table | undefined {
	return catalog.getDatabase(database ?? currentDatabase).table(table!);
}

const targetName = ({ database, table }: SystemQuery, { currentDatabase }: QueryContext) => `${database ?? currentDatabase}.${table}`;

function* mergingTables(kind: MergeKind, query: SystemQuery, context: QueryContext) {
	const { storagePolicy, volume } = query;
	if (storagePolicy !== undefined) {
		if (storagePolicy !== "default") throw new DbError("UNKNOWN_POLICY", `Unknown storage policy ${backQuote(storagePolicy)}`);
		if (volume !== "default") throw new DbError("UNKNOWN_VOLUME", `No such volume ${backQuote(volume!)} in storage policy \`default\``);
	}
	if (query.table !== undefined) {
		const table = findTable(query, context);
		if (table) yield* mergeTreesOf(table);
		return;
	}
	// Without a table it is about all for which the user has the right.
	for (const table of allTables(context)) {
		if (maySee(context, `SYSTEM ${kind}`, table.id.database, table.id.name)) yield* mergeTreesOf(table);
	}
}

function switchMerges(kind: MergeKind, start: boolean, query: SystemQuery, context: QueryContext): void {
	const releases = stopped[kind];
	for (const table of mergingTables(kind, query, context)) {
		if (start) {
			releases.get(table)?.();
			releases.delete(table);
		} else if (!releases.has(table)) {
			releases.set(table, kind === "merges" ? table.maintenance.stopMerges() : table.maintenance.stopTtlMerges());
		}
	}
}

async function controlStream(action: ControlAction, query: SystemQuery, context: QueryContext): Promise<void> {
	const name = targetName(query, context);
	const table = findTable(query, context);
	if (!table) throw new DbError("UNKNOWN_STREAM", `Stream ${name} is not found`);
	if (table.control) return table.control(action, query, context);
	const reason = `Stream shard id=${table.id.uuid} shard=${query.shard} not found.`;
	throw new DbError("RESOURCE_NOT_FOUND", `Failed to ${action} stream '${name}' shard=${query.shard} error_message=${reason}`);
}

async function controlView(action: ControlAction, query: SystemQuery, context: QueryContext): Promise<void> {
	const table = findTable(query, context);
	if (table?.engine !== "MaterializedView" || !table.control) {
		throw new DbError("UNKNOWN_STREAM", `Materialized view ${targetName(query, context)} is not found`);
	}
	await table.control(action, query, context);
	if (!query.permanent) return;
	const { database, name } = table.id;
	const value: LiteralValue = { type: "bool", value: true };
	const command: AlterCommand =
		action === "pause"
			? { kind: "modify_query_setting", settings: [{ name: "pause_on_start", value }] }
			: { kind: "reset_query_setting", names: ["pause_on_start"] };
	await executeStatement({ kind: "alter", object: "stream", database, table: name, commands: [command] }, context.child());
}

/** Tasks cannot be created yet, so there is never one with the name. */
function noTask(query: SystemQuery, { catalog, currentDatabase }: QueryContext): never {
	const database = query.database ?? currentDatabase;
	catalog.getDatabase(database);
	const error = "error={error_code=674 error_message='NotFound: '}";
	if (query.command === "EXECUTE TASK") {
		throw new DbError("UNKNOWN_TASK", `Failed to load task: name=${database}.${query.table}, ${error}`);
	}
	throw new DbError("RESOURCE_NOT_FOUND", `Failed to load task ${query.table} in database ${database}, ${error}`);
}

async function reloadDictionary(query: SystemQuery, context: QueryContext): Promise<void> {
	const { database, table: name = "" } = query;
	const dot = name.indexOf(".");
	const target = database === undefined && dot > 0 ? { ...query, database: name.slice(0, dot), table: name.slice(dot + 1) } : query;
	const { catalog, currentDatabase } = context;
	const table = catalog.database(target.database ?? currentDatabase)?.table(target.table!);
	if (table?.engine === "Dictionary" && table.control) return table.control("reload", query, context);
	const shown = database === undefined ? name : `${database}.${name}`;
	throw new DbError("BAD_ARGUMENTS", `Dictionary (${backQuote(shown)}) not found`);
}

function setLogLevel({ logLevel, loggerName }: SystemQuery, { engine: { loggers } }: QueryContext): void {
	const level = logLevel as LogLevel;
	if (loggerName === undefined) loggers?.setAll(level);
	else if (!loggers?.set(loggerName, level)) {
		const message = `No loggers found matching pattern '${loggerName}'. Use \`SYSTEM SHOW LOGGERS\` to check existing loggers.`;
		throw new DbError("BAD_ARGUMENTS", message);
	}
}

function showLoggers({ engine }: QueryContext): Block {
	const list = engine.loggers?.list() ?? [];
	const cells = [
		{ name: "logger_name", texts: list.map(([name]) => name) },
		{ name: "level", texts: list.map(([, level]) => (level === "none" ? "Unknown" : level.charAt(0).toUpperCase() + level.slice(1))) },
	];
	return new Block(
		cells.map(({ name, texts }) => ({ name, type: types.string, column: types.string.columnOf(texts) })),
		list.length,
	);
}

/** Does what is asked for. A block that it gives is the result of the statement. */
type Command = (query: SystemQuery, context: QueryContext) => unknown;

const noPython: Command = () => {
	const message = "Python Interpreter is not initialized, please check the python_path configuration, ensure each path is valid.";
	throw new DbError("RESOURCE_NOT_INITED", message);
};
const noJemalloc: Command = () => {
	throw new DbError("NOT_IMPLEMENTED", "Jemalloc support is not enabled in this build");
};
/** The engine does not have such a cache. */
const noCache: Command = () => {};

const commands: Readonly<Record<string, Command>> = {
	"DROP MMAP CACHE": noCache,
	"DROP COMPILED EXPRESSION CACHE": noCache,
	"DROP FORMAT SCHEMA CACHE": noCache,
	"JEMALLOC PURGE": noJemalloc,
	"JEMALLOC ENABLE PROFILE": noJemalloc,
	"JEMALLOC DISABLE PROFILE": noJemalloc,
	"JEMALLOC FLUSH PROFILE": noJemalloc,
	"RELOAD DICTIONARY": reloadDictionary,
	"RELOAD DICTIONARIES": (_, { engine }) => engine.dictionaries.reloadAll(),
	"STOP MERGES": (query, context) => switchMerges("merges", false, query, context),
	"START MERGES": (query, context) => switchMerges("merges", true, query, context),
	"STOP TTL MERGES": (query, context) => switchMerges("ttl merges", false, query, context),
	"START TTL MERGES": (query, context) => switchMerges("ttl merges", true, query, context),
	"FLUSH LOGS": (_, { engine }) => engine.flushLogs?.(),
	"PAUSE STREAM": (query, context) => controlStream("pause", query, context),
	"RESUME STREAM": (query, context) => controlStream("resume", query, context),
	"RECOVER STREAM": (query, context) => controlStream("recover", query, context),
	"PAUSE MATERIALIZED VIEW": (query, context) => controlView("pause", query, context),
	"RESUME MATERIALIZED VIEW": (query, context) => controlView("resume", query, context),
	"ABORT MATERIALIZED VIEW": (query, context) => controlView("abort", query, context),
	"RECOVER MATERIALIZED VIEW": (query, context) => controlView("recover", query, context),
	"SET LOG LEVEL": setLogLevel,
	"SHOW LOGGERS": (_, context) => showLoggers(context),
	"PAUSE TASK": noTask,
	"RESUME TASK": noTask,
	"EXECUTE TASK": noTask,
	"INSTALL PYTHON PACKAGE": noPython,
	"UNINSTALL PYTHON PACKAGE": noPython,
	"LIST PYTHON PACKAGES": noPython,
};

registerStatement("system", async (query, context) => {
	const result = await commands[query.command]!(query, context);
	return result instanceof Block ? rowsOf(result) : nothing;
});
