import type { TypeNode } from "../types/factory.ts";
import type {
	Expression,
	FunctionCall,
	Identifier,
	QueryOutput,
	QueryParameter,
	SelectQuery,
	SelectUnion,
	SettingChange,
	TableExpression,
	WithItem,
} from "./ast.ts";

/** The nodes of all statements other than `SELECT`. */

/** Name of a stream, a table, a view or a dictionary. */
export interface TableName {
	database?: string;
	table: string;
	uuid?: string;
}

/** What a statement is about. Statements on a database have no `table`. */
interface Target {
	database?: string;
	table?: string;
	uuid?: string;
	/** Set if a name is `{name:identifier}`. */
	parameters?: { database?: QueryParameter; table?: QueryParameter };
}

interface WithOutput {
	/** `INTO OUTFILE`, `FORMAT` and `SETTINGS` behind the statement. */
	output?: QueryOutput;
}

export type IntervalUnit =
	"nanosecond" | "microsecond" | "millisecond" | "second" | "minute" | "hour" | "day" | "week" | "month" | "quarter" | "year";

/** A constant interval, for example `5m`. */
export interface Interval {
	value: number;
	unit: IntervalUnit;
}

// Columns and storage

export interface ColumnDeclaration {
	kind: "column";
	name: string;
	type?: TypeNode;
	/** `true` for `NULL`, `false` for `NOT NULL`. */
	nullable?: boolean;
	default?: { type: "default" | "materialized" | "alias" | "ephemeral"; expression?: Expression };
	comment?: string;
	codec?: FunctionCall;
	ttl?: Expression;
	settings?: SettingChange[];
}

export interface IndexDeclaration {
	kind: "index";
	name: string;
	expression: Expression;
	type: FunctionCall;
	granularity: bigint;
}

export interface ConstraintDeclaration {
	kind: "constraint";
	name: string;
	type: "check" | "assume";
	expression: Expression;
}

export interface ProjectionDeclaration {
	kind: "projection";
	name: string;
	query: ProjectionSelect;
}

export interface ProjectionSelect {
	kind: "projection_select";
	with?: WithItem[];
	select: Expression[];
	groupBy?: Expression[];
	orderBy?: Expression;
}

/** What stands in the brackets of `CREATE STREAM name (…)`. */
export interface ColumnsDefinition {
	kind: "columns_definition";
	columns: ColumnDeclaration[];
	indices?: IndexDeclaration[];
	constraints?: ConstraintDeclaration[];
	projections?: ProjectionDeclaration[];
	primaryKey?: Expression;
}

export interface Assignment {
	kind: "assignment";
	column: string;
	expression: Expression;
}

export interface TtlElement {
	kind: "ttl_element";
	expression: Expression;
	mode: "delete" | "move" | "group_by" | "recompress";
	/** For `TO DISK` and `TO VOLUME`. */
	destination?: { type: "disk" | "volume"; name: string; ifExists?: boolean };
	where?: Expression;
	groupBy?: Expression[];
	set?: Assignment[];
	codec?: FunctionCall;
}

/** `ENGINE`, keys, `TTL` and `SETTINGS` of a stream or a database. */
export interface StorageDefinition {
	kind: "storage";
	engine?: FunctionCall;
	partitionBy?: Expression;
	primaryKey?: Expression;
	orderBy?: Expression;
	sampleBy?: Expression;
	ttl?: TtlElement[];
	settings?: SettingChange[];
}

export interface TableOverride {
	kind: "table_override";
	/** Absent in `EXPLAIN TABLE OVERRIDE`. */
	name?: string;
	columns?: ColumnsDefinition;
	storage: StorageDefinition;
}

// Dictionaries

export interface DictionaryAttribute {
	kind: "dictionary_attribute";
	name: string;
	type: TypeNode;
	default?: Expression;
	expression?: Expression;
	hierarchical?: boolean;
	bidirectional?: boolean;
	injective?: boolean;
	isObjectId?: boolean;
}

/** `key value` or `key(…)` with more pairs in the brackets. */
export interface KeyValuePair {
	kind: "pair";
	/** In lower case. */
	key: string;
	value: Expression | KeyValuePair[];
}

/** `SOURCE(CLICKHOUSE(host 'a' port 1))`: a name and pairs. */
export interface KeyValueFunction {
	kind: "key_value_function";
	name: string;
	pairs: KeyValuePair[];
}

export interface DictionaryDefinition {
	kind: "dictionary";
	primaryKey?: Expression[];
	source?: KeyValueFunction;
	lifetime?: { min: bigint; max: bigint };
	layout?: { type: string; parameters?: KeyValuePair[]; brackets: boolean };
	range?: { min: string; max: string };
	settings?: SettingChange[];
}

// CREATE

export type CreateObject =
	| "database"
	| "stream"
	| "random_stream"
	| "null_stream"
	| "external_stream"
	| "external_table"
	| "dictionary"
	| "view"
	| "materialized_view"
	| "scheduled_materialized_view";

/** `CREATE` and `ATTACH` of databases, streams, external streams and tables, views and dictionaries. */
export interface CreateQuery extends Target, WithOutput {
	kind: "create";
	object: CreateObject;
	attach?: boolean;
	ifNotExists?: boolean;
	/** `CREATE OR REPLACE VIEW` */
	orReplace?: boolean;
	temporary?: boolean;
	/** `CREATE INPUT`, an external stream that listens. */
	input?: boolean;
	/** `ATTACH STREAM name` and nothing else. */
	attachShort?: boolean;
	/** `ATTACH STREAM name FROM 'path'` */
	attachFrom?: string;
	columns?: ColumnsDefinition;
	storage?: StorageDefinition;
	/** `STORAGE_SETTINGS` of a materialized view. */
	storageSettings?: SettingChange[];
	/** `TTL` of the inner stream of a materialized view. */
	innerTtl?: TtlElement[];
	/** `INTO name` of a materialized view, `TO name` of a view. */
	to?: TableName;
	/** `INTO INNER UUID '…'` */
	toInnerUuid?: string;
	/** `AS name` */
	asTable?: TableName;
	/** `AS function(…)` */
	asFunction?: FunctionCall;
	/** `AS $$ … $$`: the Python code of an external stream or table. */
	script?: string;
	select?: SelectUnion;
	comment?: string;
	overrides?: TableOverride[];
	/** Of a dictionary. */
	attributes?: DictionaryAttribute[];
	dictionary?: DictionaryDefinition;
}

export interface FunctionArgument {
	name: string;
	type: TypeNode;
}

export interface CreateFunctionQuery {
	kind: "create_function";
	name: string;
	orReplace?: boolean;
	ifNotExists?: boolean;
	aggregate?: boolean;
	language: "sql" | "javascript" | "python" | "remote";
	/** Of SQL functions: `x -> x + 1`. */
	body?: Expression;
	/** Code of JavaScript and Python functions. */
	source?: string;
	arguments?: FunctionArgument[];
	returnType?: TypeNode;
	/** `URL '…' AUTH_METHOD '…' …` of remote functions, names in lower case. */
	remote?: KeyValuePair[];
	settings?: SettingChange[];
}

export interface CreateAlertQuery {
	kind: "create_alert";
	database?: string;
	name: string;
	orReplace?: boolean;
	ifNotExists?: boolean;
	/** `BATCH 10 EVENTS WITH TIMEOUT 5s` */
	batch?: { size: bigint; timeout: Interval };
	/** `LIMIT 1 ALERTS PER 1m` */
	limit?: { count: bigint; interval: Interval };
	functionName: string;
	select: SelectQuery;
}

export interface CreateTaskQuery {
	kind: "create_task";
	database?: string;
	name: string;
	orReplace?: boolean;
	ifNotExists?: boolean;
	schedule: Interval;
	/** One hour if it is not given. */
	timeout: Interval;
	/** Text of a JSON object, and its keys in order. */
	checkpoint?: string;
	checkpointNames?: string[];
	into?: TableName;
	/** Text of the query to run. */
	sql: string;
}

export interface CreateNamedCollectionQuery {
	kind: "create_named_collection";
	name: string;
	ifNotExists?: boolean;
	changes: SettingChange[];
	/** By name: `OVERRIDABLE` or `NOT OVERRIDABLE` behind the value. */
	overridable?: Record<string, boolean>;
}

export interface AlterNamedCollectionQuery {
	kind: "alter_named_collection";
	name: string;
	ifExists?: boolean;
	changes: SettingChange[];
	overridable?: Record<string, boolean>;
	deleteKeys: string[];
}

export interface CreateDiskQuery {
	kind: "create_disk";
	name: string;
	orReplace?: boolean;
	ifNotExists?: boolean;
	/** `disk(type = 's3', …)` */
	definition: FunctionCall;
}

export interface CreateStoragePolicyQuery {
	kind: "create_storage_policy";
	name: string;
	orReplace?: boolean;
	ifNotExists?: boolean;
	/** Text in YAML. */
	config: string;
}

export interface CreateFormatSchemaQuery {
	kind: "create_format_schema";
	name: string;
	orReplace?: boolean;
	ifNotExists?: boolean;
	body: string;
	/** `protobuf`, `avro` or `capnproto`. */
	type: string;
}

// ALTER

/** `PARTITION …`: a value, `ID '…'` or `ALL`. */
export interface Partition {
	kind: "partition";
	value?: Expression;
	/** Number of columns of the key that `value` gives. */
	fieldsCount?: number;
	id?: string;
	all?: boolean;
}

/** `PARTITION …` or `PART '…'` */
export type PartitionOrPart = Partition | { kind: "part"; name: string };

/** `TO DISK '…'`, `TO VOLUME '…'`, `TO SHARD '…'`, `TO TABLE …` */
export type MoveDestination = { type: "disk" | "volume" | "shard"; name: string } | { type: "table"; database?: string; name: string };

export type AlterCommand =
	| { kind: "add_column"; column: ColumnDeclaration; ifNotExists?: boolean }
	| {
			kind: "modify_column";
			column: ColumnDeclaration;
			ifExists?: boolean;
			remove?: "default" | "materialized" | "alias" | "comment" | "codec" | "ttl";
	  }
	| { kind: "drop_column"; name: Identifier; ifExists?: boolean }
	| { kind: "clear_column"; name: Identifier; ifExists?: boolean; partition?: Partition }
	| { kind: "rename_column"; name: Identifier; to: Identifier; ifExists?: boolean }
	| { kind: "materialize_column"; name: Identifier; partition?: Partition }
	| { kind: "comment_column"; name: Identifier; comment: string; ifExists?: boolean }
	| { kind: "add_index"; index: IndexDeclaration; ifNotExists?: boolean }
	| { kind: "drop_index"; name: Identifier; ifExists?: boolean }
	| { kind: "clear_index"; name: Identifier; ifExists?: boolean; partition?: Partition }
	| { kind: "materialize_index"; name: Identifier; ifExists?: boolean; partition?: Partition; withClear?: boolean }
	| { kind: "add_constraint"; constraint: ConstraintDeclaration; ifNotExists?: boolean }
	| { kind: "drop_constraint"; name: Identifier; ifExists?: boolean }
	| { kind: "drop_partition"; partition: PartitionOrPart; detach?: boolean }
	| { kind: "drop_detached_partition"; partition: PartitionOrPart }
	| { kind: "attach_partition"; partition: PartitionOrPart }
	| { kind: "move_partition"; partition: PartitionOrPart; to: MoveDestination }
	/** With `replace`: `REPLACE PARTITION … FROM`, else `ATTACH PARTITION … FROM`. */
	| { kind: "replace_partition"; partition: Partition; from: TableName; replace: boolean }
	| { kind: "fetch_partition"; partition: PartitionOrPart; from: string }
	| { kind: "freeze"; partition?: Partition; name?: string }
	| { kind: "unfreeze"; partition?: Partition; name: string }
	| { kind: "modify_order_by"; expression: Expression }
	| { kind: "modify_sample_by"; expression: Expression }
	| { kind: "remove_sample_by" }
	| { kind: "modify_ttl"; ttl: TtlElement[] }
	| { kind: "materialize_ttl"; partition?: Partition }
	| { kind: "remove_ttl" }
	| { kind: "delete"; where: Expression; partition?: Partition }
	| { kind: "update"; assignments: Assignment[]; where: Expression; partition?: Partition }
	| { kind: "modify_setting"; settings: SettingChange[] }
	| { kind: "reset_setting"; names: string[] }
	| { kind: "modify_query_setting"; settings: SettingChange[] }
	| { kind: "reset_query_setting"; names: string[] }
	| { kind: "modify_query"; select: SelectUnion }
	| { kind: "modify_comment"; comment: string }
	| { kind: "modify_database_setting"; settings: SettingChange[] };

export interface AlterQuery extends Target, WithOutput {
	kind: "alter";
	object: "stream" | "input" | "view" | "database";
	commands: AlterCommand[];
}

// DROP and other statements on streams

export interface DropQuery extends Target, WithOutput {
	kind: "drop";
	action: "drop" | "detach" | "truncate";
	object: "database" | "stream" | "input" | "view" | "dictionary" | "external_table";
	ifExists?: boolean;
	temporary?: boolean;
	permanently?: boolean;
	noDelay?: boolean;
	cascade?: boolean;
}

/** `DROP FUNCTION`, `DROP ALERT`, … : things that have just a name. */
export interface DropObjectQuery extends WithOutput {
	kind: "drop_object";
	object: "function" | "alert" | "task" | "disk" | "storage_policy" | "format_schema" | "named_collection";
	/** For alerts and tasks. */
	database?: string;
	name: string;
	ifExists?: boolean;
	/** `TYPE` of a format schema. */
	schemaType?: string;
}

export interface RenameQuery extends WithOutput {
	kind: "rename";
	object: "stream" | "database" | "dictionary";
	exchange?: boolean;
	elements: { from: TableName; to: TableName; ifExists?: boolean }[];
}

export interface OptimizeQuery extends Target, WithOutput {
	kind: "optimize";
	partition?: Partition;
	final?: boolean;
	deduplicate?: boolean;
	/** `DEDUPLICATE BY …` */
	deduplicateBy?: Expression[];
}

export interface CheckQuery extends Target, WithOutput {
	kind: "check";
	partition?: Partition;
}

/** `DELETE FROM name WHERE …` */
export interface DeleteQuery extends Target, WithOutput {
	kind: "delete";
	where: Expression;
}

export interface WatchQuery extends Target, WithOutput {
	kind: "watch";
	events?: boolean;
	limit?: Expression;
}

// INSERT

export interface InsertQuery {
	kind: "insert";
	database?: string;
	table?: string;
	parameters?: { database?: QueryParameter; table?: QueryParameter };
	/** `INSERT INTO FUNCTION f(…)` */
	tableFunction?: FunctionCall;
	partitionBy?: Expression;
	columns?: Expression[];
	settings?: SettingChange[];
	/** Name of the format; `Values` for `VALUES`, absent if the data come from a query without a format. */
	format?: string;
	select?: SelectUnion;
	watch?: WatchQuery;
	infile?: string;
	compression?: string;
	/** Position of the first byte of the data that follow in the text of the query; absent if there are none. */
	dataStart?: number;
}

// SET, USE, transactions

/** `SET name = value`, or the settings of another statement printed on their own. */
export interface SetQuery {
	kind: "set";
	changes: SettingChange[];
	/** `SET param_name = value`, without the prefix. */
	parameters?: { name: string; value: string }[];
}

export interface UseQuery {
	kind: "use";
	database: string;
}

export interface TransactionQuery {
	kind: "transaction";
	action: "begin" | "commit" | "rollback" | "set_snapshot";
	snapshot?: bigint;
}

// SHOW, DESCRIBE, EXISTS, EXPLAIN

/** The filters that many `SHOW` statements end with. */
interface ShowFilter {
	like?: string;
	notLike?: boolean;
	caseInsensitiveLike?: boolean;
	where?: Expression;
	limit?: Expression;
}

export interface ShowQuery extends WithOutput, ShowFilter {
	kind: "show";
	what:
		| "streams"
		| "views"
		| "inputs"
		| "dictionaries"
		| "databases"
		| "clusters"
		| "cluster"
		| "settings"
		| "filesystem_caches"
		| "processlist"
		| "functions"
		| "format_schemas"
		| "disks"
		| "storage_policies"
		| "alerts"
		| "tasks"
		| "access"
		| "privileges";
	temporary?: boolean;
	/** `SHOW CHANGED SETTINGS` */
	changed?: boolean;
	/** The database of `FROM`. */
	from?: string;
	/** Name of `SHOW CLUSTER 'name'`. */
	cluster?: string;
	/** `TYPE` of `SHOW FORMAT SCHEMAS`. */
	schemaType?: string;
}

/** `SHOW CREATE` of streams, databases and the like; `EXISTS` of the same. */
export interface ShowCreateQuery extends Target, WithOutput {
	kind: "show_create" | "exists";
	object: "stream" | "view" | "dictionary" | "database";
	temporary?: boolean;
}

/** `SHOW CREATE FUNCTION`, `SHOW CREATE ALERT`, … */
export interface ShowCreateObjectQuery extends WithOutput {
	kind: "show_create_object";
	object: "function" | "alert" | "task" | "disk" | "format_schema";
	database?: string;
	name: string;
	schemaType?: string;
}

export interface DescribeQuery extends WithOutput {
	kind: "describe";
	/** A stream, a table function or a query. */
	table: TableExpression;
}

export interface DescribeCacheQuery extends WithOutput {
	kind: "describe_cache";
	name: string;
}

export interface ExplainQuery extends WithOutput {
	kind: "explain";
	type: "ast" | "syntax" | "plan" | "pipeline" | "estimate" | "table_override" | "current_transaction";
	settings?: SettingChange[];
	query?: Statement;
	/** Of `EXPLAIN TABLE OVERRIDE`. */
	tableFunction?: FunctionCall;
	override?: TableOverride;
}

// SYSTEM, KILL, streaming control

export interface SystemQuery extends Target {
	kind: "system";
	/** The command in upper case, for example `DROP MARK CACHE` or `PAUSE MATERIALIZED VIEW`. */
	command: string;
	/** `ON CLUSTER` of commands that take it. */
	cluster?: string;
	/** Names that some commands take. */
	model?: string;
	function?: string;
	replica?: string;
	replicaZkPath?: string;
	wholeReplica?: boolean;
	shard?: number;
	fromNode?: bigint;
	toNode?: bigint;
	permanent?: boolean;
	storagePolicy?: string;
	volume?: string;
	disk?: string;
	seconds?: bigint;
	filesystemCache?: string;
	schemaCacheStorage?: string;
	schemaCacheFormat?: string;
	logLevel?: string;
	loggerName?: string;
	pythonPackage?: { name?: string; version?: string; requirements?: string; indexUrl?: string; extraIndexUrls?: string[] };
}

export interface KillQuery extends WithOutput {
	kind: "kill";
	object: "query" | "mutation" | "part_move_to_shard" | "transaction";
	where: Expression;
	sync?: boolean;
	test?: boolean;
	cluster?: string;
}

/** `UNSUBSCRIBE TO ID '…'` and `RECOVER FROM ID '…'` */
export interface SubscriptionQuery extends WithOutput {
	kind: "unsubscribe" | "recover";
	id: Expression;
}

// BACKUP and RESTORE

export interface BackupElement {
	type: "table" | "dictionary" | "database" | "all_databases" | "temporary_table" | "all_temporary_tables" | "everything";
	name?: { database?: string; table?: string };
	newName?: { database?: string; table?: string };
	partitions?: Partition[];
}

export interface BackupQuery {
	kind: "backup" | "restore";
	elements: BackupElement[];
	/** `Disk('backups', 'name')` */
	backupName: FunctionCall;
	baseBackupName?: FunctionCall;
	settings?: SettingChange[];
}

// Access control

/** `ALL EXCEPT a, b`, `NONE`, `CURRENT_USER`, names. */
export interface RolesOrUsers {
	all?: boolean;
	/** `ANY` was written for `ALL`. */
	any?: boolean;
	names: string[];
	currentUser?: boolean;
	exceptNames: string[];
	exceptCurrentUser?: boolean;
	/** The names are `ID('uuid')`. */
	ids?: boolean;
}

export interface SettingsProfileElement {
	parentProfile?: string;
	/** `parentProfile` is `ID('uuid')`. */
	parentIsId?: boolean;
	setting?: string;
	value?: SettingChange["value"];
	min?: SettingChange["value"];
	max?: SettingChange["value"];
	writability?: "writable" | "const" | "changeable_in_readonly";
}

export type HostPattern =
	| { type: "any" | "none" | "local" }
	| { type: "ip" | "name" | "regexp" | "like"; value: string /** Written with `HOST LIKE`. */; like?: boolean };

export interface Authentication {
	type:
		| "no_password"
		| "plaintext_password"
		| "sha256_password"
		| "double_sha1_password"
		| "bcrypt_password"
		| "ldap"
		| "kerberos"
		| "ssl_certificate";
	/** The password as it was written, or its hash in upper case hex digits with `isHash`. */
	password?: string;
	isHash?: boolean;
	salt?: string;
	ldapServer?: string;
	kerberosRealm?: string;
	commonNames?: string[];
	/** `IDENTIFIED BY '…'` without the name of a method. */
	implicit?: boolean;
}

export interface CreateUserQuery {
	kind: "create_user";
	alter?: boolean;
	attach?: boolean;
	ifExists?: boolean;
	ifNotExists?: boolean;
	orReplace?: boolean;
	names: { name: string; host?: string }[];
	newName?: string;
	auth?: Authentication;
	hosts?: HostPattern[];
	addHosts?: HostPattern[];
	dropHosts?: HostPattern[];
	defaultRoles?: RolesOrUsers;
	defaultDatabase?: { none?: boolean; name?: string };
	settings?: SettingsProfileElement[];
	grantees?: RolesOrUsers;
	validUntil?: Expression;
}

export interface CreateRoleQuery {
	kind: "create_role";
	alter?: boolean;
	attach?: boolean;
	ifExists?: boolean;
	ifNotExists?: boolean;
	orReplace?: boolean;
	names: string[];
	newName?: string;
	settings?: SettingsProfileElement[];
}

export interface QuotaLimits {
	randomize?: boolean;
	seconds: number;
	/** `NO LIMITS` or `TRACKING ONLY`. */
	drop?: boolean;
	/** By name of the resource, for example `queries`. */
	max: Record<string, bigint | number>;
}

export interface CreateQuotaQuery {
	kind: "create_quota";
	alter?: boolean;
	attach?: boolean;
	ifExists?: boolean;
	ifNotExists?: boolean;
	orReplace?: boolean;
	names: string[];
	newName?: string;
	keyType?: string;
	limits: QuotaLimits[];
	roles?: RolesOrUsers;
}

export interface RowPolicyName {
	name: string;
	database: string;
	table: string;
}

export interface CreateRowPolicyQuery {
	kind: "create_row_policy";
	alter?: boolean;
	attach?: boolean;
	ifExists?: boolean;
	ifNotExists?: boolean;
	orReplace?: boolean;
	names: RowPolicyName[];
	newShortName?: string;
	restrictive?: boolean;
	/** `USING …`; `null` for `NONE`. */
	filter?: Expression | null;
	roles?: RolesOrUsers;
}

export interface CreateSettingsProfileQuery {
	kind: "create_settings_profile";
	alter?: boolean;
	attach?: boolean;
	ifExists?: boolean;
	ifNotExists?: boolean;
	orReplace?: boolean;
	names: string[];
	newName?: string;
	settings?: SettingsProfileElement[];
	to?: RolesOrUsers;
}

export type AccessEntity = "user" | "role" | "quota" | "row_policy" | "settings_profile";

export interface DropAccessEntityQuery {
	kind: "drop_access_entity";
	entity: AccessEntity;
	ifExists?: boolean;
	names: string[];
	rowPolicies?: RowPolicyName[];
}

export interface AccessRight {
	/** Names of the rights, for example `SELECT` or `ALTER DELETE`. */
	access: string[];
	columns?: string[];
	/** Absent means every database (`*.*`), or the current one with {@link currentDatabase}. */
	database?: string;
	currentDatabase?: boolean;
	/** Absent means every table. */
	table?: string;
	grantOption?: boolean;
}

export interface GrantQuery {
	kind: "grant" | "revoke";
	attach?: boolean;
	/** `ADMIN OPTION FOR` and `WITH ADMIN OPTION` */
	adminOption?: boolean;
	replaceAccess?: boolean;
	replaceRoles?: boolean;
	rights: AccessRight[];
	/** The roles that are granted, instead of rights. */
	roles?: RolesOrUsers;
	/** `TO` or `FROM` whom. */
	grantees: RolesOrUsers;
	cluster?: string;
}

export interface SetRoleQuery {
	kind: "set_role";
	type: "set_role" | "set_role_default" | "set_default_role";
	roles?: RolesOrUsers;
	to?: RolesOrUsers;
}

export interface ShowGrantsQuery extends WithOutput {
	kind: "show_grants";
	for: RolesOrUsers;
}

export interface ShowAccessEntitiesQuery extends WithOutput {
	kind: "show_access_entities";
	entity: AccessEntity;
	all?: boolean;
	currentQuota?: boolean;
	currentRoles?: boolean;
	enabledRoles?: boolean;
	shortName?: string;
	on?: { database?: string; table?: string };
}

export interface ShowCreateAccessEntityQuery extends WithOutput {
	kind: "show_create_access_entity";
	entity: AccessEntity;
	names: string[];
	rowPolicies?: RowPolicyName[];
	currentQuota?: boolean;
	currentUser?: boolean;
	all?: boolean;
	shortName?: string;
	on?: { database?: string; table?: string };
}

/** `EXTERNAL DDL FROM mysql(…) …` */
export interface ExternalDdlQuery {
	kind: "external_ddl";
	from: FunctionCall;
	ddl: Statement;
}

export type Statement =
	| SelectUnion
	| CreateQuery
	| CreateFunctionQuery
	| CreateAlertQuery
	| CreateTaskQuery
	| CreateNamedCollectionQuery
	| AlterNamedCollectionQuery
	| CreateDiskQuery
	| CreateStoragePolicyQuery
	| CreateFormatSchemaQuery
	| AlterQuery
	| DropQuery
	| DropObjectQuery
	| RenameQuery
	| OptimizeQuery
	| CheckQuery
	| DeleteQuery
	| WatchQuery
	| InsertQuery
	| SetQuery
	| UseQuery
	| TransactionQuery
	| ShowQuery
	| ShowCreateQuery
	| ShowCreateObjectQuery
	| DescribeQuery
	| DescribeCacheQuery
	| ExplainQuery
	| SystemQuery
	| KillQuery
	| SubscriptionQuery
	| BackupQuery
	| CreateUserQuery
	| CreateRoleQuery
	| CreateQuotaQuery
	| CreateRowPolicyQuery
	| CreateSettingsProfileQuery
	| DropAccessEntityQuery
	| GrantQuery
	| SetRoleQuery
	| ShowGrantsQuery
	| ShowAccessEntitiesQuery
	| ShowCreateAccessEntityQuery
	| ExternalDdlQuery;
