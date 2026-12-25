import type { QueryContext } from "../interpreter/context.ts";
import { targetId } from "../interpreter/statements/common.ts";
import { accessFlags } from "../parser/access-types.ts";
import type { AlterCommand, BackupQuery, CreateQuery, Identifier, SettingChange, Statement, SystemQuery } from "../parser/ast.ts";
import { type RightsElement, rightFlags } from "./rights.ts";

/** What the user of a statement must have. Reading, inserting and calling functions is checked where it is done. */

/** Rights by name, such as `SELECT, DROP TABLE`, on the whole server unless there is a database. */
export interface Need {
	readonly rights: string;
	readonly database?: string | undefined;
	readonly table?: string | undefined;
	readonly columns?: readonly string[] | undefined;
}

export const elementOf = ({ rights, ...place }: Need): RightsElement => ({ flags: rightFlags(...rights.split(", ")), ...place });

type Target = { database?: string; table?: string };

const alterRights: Readonly<Record<AlterCommand["kind"], string>> = {
	add_column: "ALTER ADD COLUMN",
	modify_column: "ALTER MODIFY COLUMN",
	drop_column: "ALTER DROP COLUMN",
	clear_column: "ALTER CLEAR COLUMN",
	rename_column: "ALTER RENAME COLUMN",
	materialize_column: "ALTER MATERIALIZE COLUMN",
	comment_column: "ALTER COMMENT COLUMN",
	add_index: "ALTER ADD INDEX",
	drop_index: "ALTER DROP INDEX",
	clear_index: "ALTER CLEAR INDEX",
	materialize_index: "ALTER MATERIALIZE INDEX",
	add_constraint: "ALTER ADD CONSTRAINT",
	drop_constraint: "ALTER DROP CONSTRAINT",
	drop_partition: "ALTER DELETE",
	drop_detached_partition: "ALTER DELETE",
	attach_partition: "INSERT",
	move_partition: "ALTER MOVE PARTITION",
	replace_partition: "INSERT, ALTER DELETE",
	fetch_partition: "ALTER FETCH PARTITION",
	freeze: "ALTER FREEZE PARTITION",
	unfreeze: "ALTER FREEZE PARTITION",
	modify_order_by: "ALTER ORDER BY",
	modify_sample_by: "ALTER SAMPLE BY",
	remove_sample_by: "ALTER SAMPLE BY",
	modify_ttl: "ALTER TTL",
	materialize_ttl: "ALTER MATERIALIZE TTL",
	remove_ttl: "ALTER TTL",
	delete: "ALTER DELETE",
	update: "ALTER UPDATE",
	modify_setting: "ALTER SETTINGS",
	reset_setting: "ALTER SETTINGS",
	modify_query_setting: "ALTER VIEW MODIFY QUERY",
	reset_query_setting: "ALTER VIEW MODIFY QUERY",
	modify_query: "ALTER VIEW MODIFY QUERY",
	modify_comment: "ALTER MODIFY COMMENT",
	modify_database_setting: "ALTER DATABASE SETTINGS",
};

/** The columns that the right for a command names. */
function columnsOf(command: AlterCommand): readonly string[] | undefined {
	switch (command.kind) {
		case "add_column":
		case "modify_column":
			return [command.column.name];
		case "drop_column":
		case "clear_column":
		case "rename_column":
		case "comment_column":
			return [command.name.parts.join(".")];
		case "update":
			return command.assignments.map(({ column }) => column);
		default:
			return undefined;
	}
}

function* alterNeeds(command: AlterCommand, on: { database: string; table?: string }, { currentDatabase }: QueryContext): Generator<Need> {
	if (command.kind === "move_partition" && (command.to.type === "table" || command.to.type === "shard")) {
		const { to } = command;
		yield { rights: "SELECT, ALTER DELETE", ...on };
		if (to.type === "table") yield { rights: "INSERT", database: to.database ?? currentDatabase, table: to.name };
		else yield { rights: "MOVE PARTITION BETWEEN SHARDS" };
		return;
	}
	if (command.kind === "replace_partition") {
		yield { rights: "SELECT", database: command.from.database ?? currentDatabase, table: command.from.table };
	}
	yield { rights: alterRights[command.kind], ...on, columns: columnsOf(command) };
}

/** The rights to read and write what is outside of the server, by the engine that does it. */
const sourceRights: Readonly<Record<string, string>> = {
	File: "FILE",
	URL: "URL",
	S3: "S3",
	Iceberg: "S3",
	Hudi: "S3",
	DeltaLake: "S3",
	MySQL: "MYSQL",
	PostgreSQL: "POSTGRES",
	MaterializedPostgreSQL: "POSTGRES",
	MongoDB: "MONGO",
	Distributed: "REMOTE",
};

const functionEngines: Readonly<Record<string, string>> = {
	file: "File",
	url: "URL",
	s3: "S3",
	s3_cluster: "S3",
	mysql: "MySQL",
	postgresql: "PostgreSQL",
	remote: "Distributed",
	remote_secure: "Distributed",
	cluster: "Distributed",
	cluster_all_replicas: "Distributed",
};

/** What calling a table function takes. */
export function tableFunctionRights(name: string, allowsReadonly = false): string {
	const source = sourceRights[functionEngines[name.toLowerCase()] ?? ""];
	return [allowsReadonly ? [] : ["CREATE TEMPORARY TABLE"], source ?? []].flat().join(", ");
}

const settingValue = (settings: readonly SettingChange[] | undefined, name: string): string | undefined => {
	const value = settings?.find((setting) => setting.name === name)?.value;
	return value?.type === "string" ? value.value : undefined;
};

function* createNeeds(query: CreateQuery, { currentDatabase }: QueryContext): Generator<Need> {
	const { object, orReplace, temporary, to, storage } = query;
	const on = { database: query.database ?? currentDatabase, table: query.table };
	if (object === "database") yield { rights: "CREATE DATABASE", database: query.database };
	else if (object === "dictionary") yield { rights: "CREATE DICTIONARY", ...on };
	else if (object.endsWith("view")) yield { rights: orReplace ? "CREATE VIEW, DROP VIEW" : "CREATE VIEW", ...on };
	else if (temporary) yield { rights: "CREATE TEMPORARY TABLE" };
	else yield { rights: "CREATE TABLE", ...on };
	if (to) yield { rights: "SELECT, INSERT", database: to.database ?? currentDatabase, table: to.table };
	const source = sourceRights[storage?.engine?.name ?? ""];
	if (source) yield { rights: source };
	if (object.startsWith("external")) {
		const collection = settingValue(storage?.settings, "named_collection");
		if (collection) yield { rights: "NAMED COLLECTION", database: collection };
	}
}

const systemRights: Readonly<Record<string, string>> = {
	SUSPEND: "SYSTEM SHUTDOWN",
	"DROP INDEX MARK CACHE": "SYSTEM DROP MARK CACHE",
	"DROP INDEX UNCOMPRESSED CACHE": "SYSTEM DROP UNCOMPRESSED CACHE",
	"SET LOG LEVEL": "SYSTEM RELOAD CONFIG",
	"SHOW LOGGERS": "SYSTEM RELOAD CONFIG",
	"INSTALL PYTHON PACKAGE": "SYSTEM RELOAD CONFIG",
	"UNINSTALL PYTHON PACKAGE": "SYSTEM RELOAD CONFIG",
	"LIST PYTHON PACKAGES": "SYSTEM RELOAD CONFIG",
	"START THREAD FUZZER": "SYSTEM THREAD FUZZER",
	"STOP THREAD FUZZER": "SYSTEM THREAD FUZZER",
};

function* systemNeeds({ command, database, table, volume }: SystemQuery, { currentDatabase }: QueryContext): Generator<Need> {
	const rights = command.startsWith("JEMALLOC") ? "SYSTEM JEMALLOC" : (systemRights[command] ?? `SYSTEM ${command}`);
	if (accessFlags(rights) === undefined) return;
	if (table !== undefined && !command.startsWith("RELOAD")) yield { rights, database: database ?? currentDatabase, table };
	// Without a table these leave out all tables for which there is no right.
	else if (volume !== undefined || !/^(START|STOP) (?!THREAD)/.test(command)) yield { rights };
}

/** Statements for which the name of the right is that of the statement. */
const objectNames = {
	function: "FUNCTION",
	alert: "ALERT",
	task: "TASK",
	disk: "DISK",
	storage_policy: "STORAGE POLICY",
	format_schema: "FORMAT SCHEMA",
	named_collection: "NAMED COLLECTION",
} as const;

const showRights: Readonly<Record<string, string>> = {
	functions: "SHOW FUNCTIONS",
	format_schemas: "SHOW FORMAT SCHEMAS",
	alerts: "SHOW ALERTS",
	tasks: "SHOW TASKS",
	access: "SHOW ACCESS",
	filesystem_caches: "SHOW FILESYSTEM CACHES",
};

/** Each table that is saved must be readable, and each that comes back must take rows. */
function* backupNeeds({ kind, elements }: BackupQuery, { catalog, currentDatabase }: QueryContext): Generator<Need> {
	const rights = kind === "backup" ? "SELECT" : "INSERT";
	for (const { type, name, newName } of elements) {
		const { database, table } = (kind === "restore" ? newName : undefined) ?? name ?? {};
		if (type === "table" || type === "dictionary") yield { rights, database: database ?? currentDatabase, table };
		else if (type === "database" || type === "all_databases" || type === "everything") {
			const all = Array.from(catalog.databases()).filter(({ name }) => (type === "database" ? name === database : name !== "system"));
			for (const { name } of type === "database" ? [{ name: database! }] : all) yield { rights: "SHOW TABLES", database: name };
			if (kind === "restore") yield { rights, database };
			else for (const one of all) for (const table of one.tableNames()) yield { rights, database: one.name, table };
		}
	}
}

const tableOf = ({ parts }: Identifier): Target => (parts.length > 1 ? { database: parts[0]!, table: parts[1]! } : { table: parts[0]! });

export function* needsOf(statement: Statement, context: QueryContext): Generator<Need> {
	const { currentDatabase } = context;
	const on = ({ database, table }: Target) => ({ database: database ?? currentDatabase, ...(table !== undefined && { table }) });
	/** The same, but nothing for temporary tables, which are always one's own. */
	const onTable = function* (rights: string, target: Target): Generator<Need> {
		const { database, name } = targetId(target, context);
		if (database !== "") yield { rights, database, table: name };
	};
	switch (statement.kind) {
		case "create":
			yield* createNeeds(statement, context);
			break;
		case "alter":
			for (const command of statement.commands) yield* alterNeeds(command, on(statement), context);
			break;
		case "rename":
			for (const { from, to } of statement.elements) {
				yield { rights: "SELECT, DROP TABLE", ...on(from) };
				yield { rights: "INSERT, CREATE TABLE", ...on(to) };
				if (!statement.exchange) continue;
				yield { rights: "INSERT, CREATE TABLE", ...on(from) };
				yield { rights: "SELECT, DROP TABLE", ...on(to) };
			}
			break;
		case "optimize":
			yield* onTable("OPTIMIZE", statement);
			break;
		case "delete":
			yield* onTable("ALTER DELETE", statement);
			break;
		case "check":
			yield* onTable("SHOW TABLES", statement);
			break;
		case "describe":
			if (statement.table.table) yield* onTable("SHOW COLUMNS", tableOf(statement.table.table));
			break;
		case "show_create":
			if (statement.object === "database") yield { rights: "SHOW DATABASES", database: statement.database };
			else if (!statement.temporary) yield* onTable(statement.object === "dictionary" ? "SHOW DICTIONARIES" : "SHOW COLUMNS", statement);
			break;
		case "exists":
			if (statement.object === "database") yield { rights: "SHOW DATABASES", database: statement.database };
			else if (!statement.temporary) {
				yield { rights: statement.object === "dictionary" ? "SHOW DICTIONARIES" : "SHOW TABLES", ...on(statement) };
			}
			break;
		case "use":
			yield { rights: "SHOW DATABASES", database: statement.database };
			break;
		case "show": {
			const rights = showRights[statement.what];
			if (rights) yield { rights };
			else if (statement.what === "inputs" && context.settings.bool("verbose")) yield { rights: "SHOW TABLES" };
			break;
		}
		case "show_create_object":
			yield { rights: `SHOW ${objectNames[statement.object]}S` };
			break;
		case "describe_cache":
			yield { rights: "SHOW FILESYSTEM CACHES" };
			break;
		case "create_function":
		case "create_alert":
		case "create_task":
		case "create_disk":
		case "create_storage_policy":
		case "create_format_schema": {
			const name = objectNames[statement.kind.slice("create_".length) as keyof typeof objectNames];
			yield { rights: `CREATE ${name}` };
			if ("orReplace" in statement && statement.orReplace) yield { rights: `DROP ${name}` };
			break;
		}
		case "create_named_collection":
			yield { rights: "CREATE NAMED COLLECTION" };
			break;
		case "alter_named_collection":
			yield { rights: "ALTER NAMED COLLECTION" };
			break;
		case "drop_object":
			yield { rights: `DROP ${objectNames[statement.object]}` };
			break;
		case "backup":
		case "restore":
			yield* backupNeeds(statement, context);
			break;
		case "system":
			yield* systemNeeds(statement, context);
	}
}
