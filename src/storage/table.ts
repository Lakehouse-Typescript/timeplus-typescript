import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { findHints } from "../common/hints.ts";
import type { ActionsDag } from "../interpreter/actions.ts";
import type { QueryContext } from "../interpreter/context.ts";
import type { Stage } from "../interpreter/query.ts";
import type { SeekPoint } from "../interpreter/rewrite/seek.ts";
import { type StreamSemantic, semanticOf } from "../interpreter/rewrite/semantic.ts";
import type { PreparedSet, PreparedSets } from "../interpreter/set.ts";
import type { TableJoin } from "../interpreter/table-join.ts";
import type {
	AlterCommand,
	ConstraintDeclaration,
	CreateQuery,
	Expression,
	IndexDeclaration,
	LiteralValue,
	Partition,
	ProjectionDeclaration,
	SelectQuery,
	SelectUnion,
	SettingChange,
	TtlElement,
} from "../parser/ast.ts";
import { backQuoteIfNeeded } from "../parser/index.ts";
import type { Chunk } from "../processors/chunk.ts";
import type { AggregateDescription, JoinDescription, SortDescription } from "../processors/descriptions.ts";
import type { JoinSide } from "../processors/join/join.ts";
import type { PlanStep } from "../processors/plan.ts";
import type { StreamingWindow } from "../streaming/windows.ts";
import type { DataType } from "../types/index.ts";
import type { Activity } from "./activity.ts";
import type { ColumnsDescription } from "./columns.ts";
import type { StoragePolicy } from "./disks/policy.ts";
import { TableUsers } from "./table-users.ts";

export interface TableId {
	readonly database: string;
	readonly name: string;
	readonly uuid?: string | undefined;
}

/** `database.table` as it stands in messages. */
export const nameOf = ({ database, name }: TableId): string =>
	database ? `${backQuoteIfNeeded(database)}.${backQuoteIfNeeded(name)}` : backQuoteIfNeeded(name);

/** `database.table (uuid)`, as some messages have it. */
export const nameWithUuid = (id: TableId): string => (id.uuid ? `${nameOf(id)} (${id.uuid})` : nameOf(id));

/** How rows of a stream relate to each other. */
export type StorageSemantic = "append" | "changelog" | "changelog_kv" | "versioned_kv" | "mutable";

/** Expressions that rows are ordered, partitioned or sampled by. */
export interface KeyDescription {
	/** As it was written. */
	readonly definition: Expression;
	readonly expressions: readonly Expression[];
	/** Names of the columns that the expressions make. */
	readonly names: readonly string[];
	readonly types: readonly DataType[];
	/** 1 for ascending, -1 for descending, by expression. */
	readonly directions?: readonly (1 | -1)[];
	/** Computes the columns from those of the table. */
	readonly actions: ActionsDag;
}

/** An index that says of some granules that they cannot have what a query looks for. */
export interface IndexDescription {
	readonly definition: IndexDeclaration;
	readonly name: string;
	/** `minmax`, `set`, `bloom_filter`, … */
	readonly type: string;
	readonly arguments: readonly LiteralValue[];
	readonly expressions: readonly Expression[];
	readonly names: readonly string[];
	readonly types: readonly DataType[];
	readonly actions: ActionsDag;
	/** How many granules of the table one granule of the index is about. */
	readonly granularity: number;
}

export interface ConstraintDescription {
	readonly definition: ConstraintDeclaration;
	readonly name: string;
	/** `assume` is not checked but used by optimizations. */
	readonly mode: "check" | "assume";
	readonly expression: Expression;
	readonly actions: ActionsDag;
	/** Column of {@link actions} with the condition. */
	readonly column: string;
}

/** Part of the rows, or aggregates of them, kept in an order of their own next to the rows. */
export interface ProjectionDescription {
	readonly definition: ProjectionDeclaration;
	readonly name: string;
	readonly kind: "normal" | "aggregate";
	/** Columns of the table that it is made of. */
	readonly required: readonly string[];
	/** What it keeps, with keys and settings of its own. */
	readonly metadata: TableMetadata;
	/** Computes keys and arguments of aggregate functions, or the columns of a normal projection, from those of the table. */
	readonly actions: ActionsDag;
	readonly keys: readonly string[];
	readonly aggregates: readonly AggregateDescription[];
	/** `_minmax_count_projection`, which every table has and which is not in its definition. */
	readonly implicit?: boolean;
}

/** `x = sum(y)` in `TTL … GROUP BY … SET`. */
export interface TtlAssignment {
	readonly column: string;
	/** Column of {@link actions} with the new value. */
	readonly result: string;
	readonly actions: ActionsDag;
}

export interface TtlDescription {
	readonly mode: TtlElement["mode"];
	readonly expression: Expression;
	readonly actions: ActionsDag;
	/** Column of {@link actions} with the time when a row expires. */
	readonly column: string;
	readonly where?: { readonly actions: ActionsDag; readonly column: string } | undefined;
	readonly groupBy?:
		| {
				readonly keys: readonly string[];
				readonly aggregates: readonly AggregateDescription[];
				readonly assignments: readonly TtlAssignment[];
		  }
		| undefined;
	readonly destination?: TtlElement["destination"] | undefined;
	readonly codec?: Expression | undefined;
}

/** When rows of a table go away, are put together, compressed in another way or moved. */
export interface TableTtl {
	/** As it was written. */
	readonly definition: readonly TtlElement[];
	readonly rows?: TtlDescription | undefined;
	readonly rowsWhere: readonly TtlDescription[];
	readonly moves: readonly TtlDescription[];
	readonly recompression: readonly TtlDescription[];
	readonly groupBy: readonly TtlDescription[];
}

export interface TableMetadata {
	readonly columns: ColumnsDescription;
	readonly comment: string;
	readonly settings: readonly SettingChange[];
	readonly indexes?: readonly IndexDescription[] | undefined;
	readonly constraints?: readonly ConstraintDescription[] | undefined;
	readonly projections?: readonly ProjectionDescription[] | undefined;
	readonly ttl?: TableTtl | undefined;
	/** `TTL` of columns, by name. */
	readonly columnTtl?: ReadonlyMap<string, TtlDescription> | undefined;
	readonly sortingKey?: KeyDescription | undefined;
	/** A prefix of the sorting key. */
	readonly primaryKey?: KeyDescription | undefined;
	readonly partitionKey?: KeyDescription | undefined;
	readonly samplingKey?: KeyDescription | undefined;
	/** The query of a view. */
	readonly select?: SelectUnion | undefined;
	/** Raised by each `ALTER`. */
	readonly version: number;
}

/** A condition that rows must meet, worked out before other columns are read. */
export interface PrewhereDescription {
	readonly actions: ActionsDag;
	/** Name of the column with the condition. */
	readonly column: string;
	readonly removeColumn: boolean;
	/** A row policy, applied before. */
	readonly rowFilter?: { readonly actions: ActionsDag; readonly column: string } | undefined;
}

/** From where a streaming query reads. */
export interface StreamingRead {
	/** `seek_to` and conditions on the event time or the sequence number: one point for all shards, or one for each. */
	readonly seekTo: readonly SeekPoint[];
	/** Read what the columnar part has, and go on with the log after that. */
	readonly backfill: boolean;
	/** Rows must come in the order of their event time while old ones are read. */
	readonly inOrder: boolean;
}

/** What a query gets when it reads a table or another query. */
export interface StreamFacts extends StreamSemantic {
	/** It aggregates a stream without windows, so that its rows change with time. */
	readonly aggregates: boolean;
}

/** What a query wants from a table. A table may use the hints or not, except {@link final}, {@link sample} and {@link prewhere}. */
export interface ReadRequest {
	/**
	 * Names of columns, subcolumns and virtual columns. The step must give exactly these, in this order, except that
	 * {@link prewhere} is applied to them.
	 */
	readonly columns: readonly string[];
	readonly context: QueryContext;
	/** The query after analysis. */
	readonly query?: SelectQuery | undefined;
	/** The query of a view, with conditions of {@link query} pushed into it. */
	readonly viewQuery?: SelectUnion | undefined;
	/** Sets of `IN`, to skip data with. */
	readonly sets?: PreparedSets | undefined;
	/** Set if the query is a streaming one. */
	readonly streaming?: StreamingRead | undefined;
	/** The query wants a changelog: rows that are replaced come again with `_tp_delta = -1`. */
	readonly changes?: { /** Leave out rows with an older version. */ readonly dropLateRows: boolean } | undefined;
	readonly final: boolean;
	readonly sample?: { readonly size: number; readonly offset: number } | undefined;
	readonly prewhere?: PrewhereDescription | undefined;
	/** The condition of `additional_table_filters`, which a later step checks. */
	readonly additionalFilter?: { readonly actions: ActionsDag; readonly column: string } | undefined;
	/** The query sorts by this, or groups by it if `limit` is 0. Rows may come in that order. */
	readonly order?: { readonly columns: SortDescription; readonly limit: number } | undefined;
	/** The query needs no more than this many rows, whichever they are; 0 means all. */
	readonly limit: number;
	/** The same, but only for rows that meet the condition of the query; for tables that can tell exactly which rows do. */
	readonly limitAfterFilter: number;
	/** The same for rows that meet the condition and are sorted as the query says, if it sorts them. */
	readonly limitAfterSorting?: number | undefined;
	/** The query is `SELECT count()` without conditions, so that only the number of rows matters. */
	readonly onlyCount?: boolean | undefined;
	readonly maxBlockSize: number;
	/** How far the table has to compute the query; the same that {@link Table.stage} gave. */
	readonly stage: Stage;
	/** Reads with one thread, as far as `EXPLAIN PIPELINE` is concerned. */
	readonly singleStream: boolean;
	/** The same for a number of threads other than `max_threads`. */
	readonly streams?: number | undefined;
}

/** How many streams a table is asked to read with. There can be more of them than threads, so that no thread has to wait for work. */
export function streamsOf({ singleStream, streams, context: { settings } }: ReadRequest): number {
	if (singleStream) return 1;
	if (streams !== undefined) return streams;
	const threads = settings.number("max_threads");
	return threads > 1 ? Math.max(1, Math.floor(threads * settings.number("max_streams_to_max_threads_ratio"))) : 1;
}

export interface WriteOptions {
	/** `PARTITION BY` of the statement. */
	readonly partitionBy?: Expression | undefined;
	/** The rows come from a query that does not end. */
	readonly streaming?: boolean;
}

/** Takes the rows of an `INSERT`. */
export interface Sink {
	/** Columns that chunks must have. */
	readonly header: Header;
	write(chunk: Chunk): void | Promise<void>;
	/** Makes the rows readable that were written so far. Absent if only {@link finish} does that. */
	flush?(): void | Promise<void>;
	/** Called once after the last chunk. When it is done, the rows are safe and can be read. */
	finish(): void | Promise<void>;
	/** Called instead of {@link finish} if the query fails. */
	abort(error: unknown): void;
}

export interface TableFeatures {
	/** Keeps rows with `FINAL` in mind. */
	readonly final?: boolean;
	readonly prewhere?: boolean;
	readonly sampling?: boolean;
	readonly subcolumns?: boolean;
	/** Can have columns such as `json`; by default if it has subcolumns. */
	readonly dynamicSubcolumns?: boolean;
	/** Can be read as a never ending stream. */
	readonly streaming?: boolean;
	/** Reading that starts at a time gives no row from before it. */
	readonly accurateSeek?: boolean;
	readonly partitions?: boolean;
	readonly ttl?: boolean;
	readonly mutations?: boolean;
	/** Settings can be changed even if the definition has none. */
	readonly settings?: boolean;
	/** `count()` without a condition can be answered from {@link Table.totalRows}. */
	readonly trivialCount?: boolean;
	/** Conditions `x IN (…)` can use an index. */
	readonly indexForIn?: boolean;
	/** Rows can be looked up by single keys, for joins. */
	readonly keyValue?: boolean;
	/** Reads from another system. */
	readonly external?: boolean;
	/** Reads from other servers, which compute parts of the queries. */
	readonly remote?: boolean;
	/** Made by the engine, such as `system.one`. */
	readonly system?: boolean;
	/** A column can be `AUTO_INCREMENT`. */
	readonly autoIncrement?: boolean;
	/** Streams of a reading get about the same number of rows. */
	readonly evenReading?: boolean;
	/** `DELETE FROM` removes the rows from the blocks. */
	readonly deletes?: boolean;
	/** `DELETE FROM` marks the rows in the column `_row_exists`. */
	readonly lightweightDelete?: boolean;
	/** `INSERT … PARTITION BY` */
	readonly insertPartitions?: boolean;
	/**
	 * How the blocks of an `INSERT` are put together for {@link Table.write}: `large` ones of `min_insert_block_size_rows`, which is what
	 * tables get if they do not say anything, `small` ones of `max_block_size`, or as they come. `as read` is as they come, too, but a
	 * simple `INSERT … SELECT` reads large ones.
	 */
	readonly insertBlocks?: "large" | "small" | "as they come" | "as read";
}

export interface JoinSideRequest {
	/** The keys and columns of the join, in the names of the query. */
	readonly join: TableJoin;
	/** Columns of the table that are asked for. */
	readonly columns: readonly string[];
	readonly context: QueryContext;
}

export interface JoinSideAnswer {
	readonly side: JoinSide;
	readonly description: JoinDescription;
}

export interface ColumnSize {
	readonly compressed: number;
	readonly uncompressed: number;
}

type CommandOf<Kind extends AlterCommand["kind"]> = Extract<AlterCommand, { kind: Kind }>;

/** Changes the rows of parts that are there already. */
export type MutationCommand = CommandOf<
	"delete" | "update" | "materialize_column" | "materialize_index" | "materialize_ttl" | "clear_column" | "clear_index"
>;

/** Does something with whole partitions or parts. */
export type PartitionCommand = CommandOf<
	| "drop_partition"
	| "drop_detached_partition"
	| "attach_partition"
	| "move_partition"
	| "replace_partition"
	| "fetch_partition"
	| "freeze"
	| "unfreeze"
>;

/** The name that messages have for a command which changes the definition of a table. */
export function alterTypeOf(command: AlterCommand): string {
	const { kind } = command;
	if (kind === "modify_comment") return "COMMENT_TABLE";
	if (kind === "freeze" || kind === "unfreeze") return `${kind.toUpperCase()}_${command.partition ? "PARTITION" : "ALL"}`;
	return kind.replace("clear", "drop").toUpperCase();
}

/** Whether a command only changes a comment. */
export function isCommentChange(command: AlterCommand): boolean {
	if (command.kind === "modify_comment" || command.kind === "comment_column") return true;
	if (command.kind !== "modify_column") return false;
	const { comment, codec, type, default: made, ttl } = command.column;
	return comment !== undefined && !codec && !type && !made && !ttl;
}

/** Checks the views that read a column before an engine drops it. */
export type CheckViews = (table: Table, column: string) => Promise<void>;

/** An `ALTER` that changes the definition of a table. */
export interface TableChange {
	readonly commands: readonly AlterCommand[];
	/** The definition as it will be. */
	readonly metadata: TableMetadata;
	/** Writes the new definition down. The table calls it when nothing can fail any more, and before it changes rows. */
	readonly save: () => void | Promise<void>;
}

/** What `SYSTEM PAUSE …`, `RESUME …` and so on want from a stream, a materialized view or a dictionary. */
export type ControlAction = "pause" | "resume" | "recover" | "abort" | "reload";

export interface OptimizeRequest {
	readonly partition?: Partition | undefined;
	readonly final: boolean;
	readonly deduplicate: boolean;
	/** Names of columns; all of them if there are none. */
	readonly deduplicateBy: readonly string[];
}

/** A row of `CHECK STREAM`. */
export interface CheckResult {
	readonly path: string;
	readonly passed: boolean;
	readonly message: string;
}

/** A row of the result of an `ALTER … PARTITION`. */
export interface PartitionResult {
	readonly command: string;
	readonly partitionId: string;
	readonly part: string;
	readonly oldPart?: string;
	readonly backupName?: string;
	readonly backupPath?: string;
	readonly partBackupPath?: string;
}

/** A stream, table, view, dictionary or external thing that queries can name. */
export abstract class Table {
	id: TableId;
	metadata: TableMetadata;
	/** Absent if nobody counts it. */
	readonly activity?: Activity;
	/** The queries that use it, see {@link QueryContext.use}. */
	readonly users = new TableUsers();
	/** `CREATE …` as it is kept, and as `SHOW CREATE` prints it. */
	definition: CreateQuery | undefined;

	constructor(id: TableId, metadata: TableMetadata) {
		this.id = id;
		this.metadata = metadata;
	}

	/** Name of the engine as in `system.tables`, for example `MergeTree`. */
	abstract readonly engine: string;

	/** What some messages call the engine. */
	get storageName(): string {
		return this.engine;
	}

	get features(): TableFeatures {
		return {};
	}

	/** False while the table still has to find its columns or its rows. Views wait for it. */
	get isReady(): boolean {
		return true;
	}

	/** What `EXPLAIN PIPELINE` calls the processor that writes, if it is not named after the engine. */
	get sinkName(): string | undefined {
		return undefined;
	}

	/** Columns that every table of this kind has without being asked, such as `_part`. */
	get virtuals(): readonly NameAndType[] {
		return [];
	}

	/** What {@link virtuals} are for `table(…)`, which reads the rows that are there and ends. */
	get historicalVirtuals(): readonly NameAndType[] {
		return this.virtuals;
	}

	get semantic(): StorageSemantic {
		return "append";
	}

	/** Folder with its data, if it keeps any in files. */
	get dataPath(): string | undefined {
		return undefined;
	}

	/** The disks for its data, if it can be on several. */
	get storagePolicy(): StoragePolicy | undefined {
		return undefined;
	}

	/** Steers a table that works by itself. `shard` is the one that a statement about a stream names. */
	control?(
		action: ControlAction,
		options: { readonly shard?: number; readonly permanent?: boolean },
		context: QueryContext,
	): void | Promise<void>;

	/** What queries see. Differs from {@link metadata} for materialized views, whose rows are in another table. */
	get queryMetadata(): TableMetadata {
		return this.metadata;
	}

	/** What a `SELECT` from it gives, and whether that ends. Views have to look at their query for it. */
	facts(context: QueryContext): StreamFacts | Promise<StreamFacts> {
		const streaming = (this.features.streaming ?? false) && context.settings.string("query_mode") !== "table";
		return { ...semanticOf(this.semantic, streaming), aggregates: false };
	}

	/** The last record of each shard whose rows are in the parts, if this is a stream whose rows can be given again at their old speed. */
	get lastSequences(): readonly number[] | undefined {
		return undefined;
	}

	/** Stands for a subquery or a view inside of a table function such as `tumble`. */
	get proxiesQuery(): boolean {
		return false;
	}

	/** The query that the table stands for, if it is a view. Conditions on the view can go into it. */
	get inlineQuery(): SelectUnion | undefined {
		return undefined;
	}

	/** What the rows come from in the end: a query, or a table that has them. */
	get origin(): Table | SelectUnion {
		return this.inlineQuery ?? this;
	}

	/** The table that `name(parameter = value)` stands for, if this is a view with parameters. */
	withParameters?(values: ReadonlyMap<string, string>, context: QueryContext): Promise<Table>;

	/** The table that `name(arguments)` stands for, if this one can be used like a table function. */
	called?(args: readonly Expression[], context: QueryContext): Table | Promise<Table>;

	/** The values of a table that is made for the right side of `IN`. */
	get preparedSet(): PreparedSet | undefined {
		return undefined;
	}

	/** What a join needs if this table is its right side and keeps its rows by key; absent if they have to be read. */
	joinSide?(request: JoinSideRequest): JoinSideAnswer | undefined;

	/** `SELECT` must act as if it had `FINAL`. */
	needsFinal(_columns: readonly string[]): boolean {
		return false;
	}

	/** Columns that `PREWHERE` can use; absent if all can. */
	get prewhereColumns(): ReadonlySet<string> | undefined {
		return undefined;
	}

	/** Bytes that each column takes, to find one that is cheap to read. Empty if that is not known. */
	columnSizes(): ReadonlyMap<string, ColumnSize> {
		return new Map();
	}

	/** The column to read if a query only wants to know how many rows there are. */
	get preferredColumn(): string | undefined {
		return undefined;
	}

	/** Set for `tumble`, `hop` and `session`. */
	get windowKind(): StreamingWindow["kind"] | undefined {
		return undefined;
	}

	/** Checks the sizes of the window, if there is one. */
	makeWindow(): StreamingWindow | undefined {
		return undefined;
	}

	/** Columns that a time window over the table needs, whether or not the query asks for them. */
	get windowColumns(): readonly string[] {
		return [];
	}

	/** Names of columns that look like a name that is not there. */
	columnHints(name: string): string[] {
		return findHints(
			name,
			this.queryMetadata.columns.physical.map((column) => column.name),
			1,
		);
	}

	/** Adds the step that reads the table. */
	read(_request: ReadRequest): PlanStep | Promise<PlanStep> {
		throw this.#cannot("Method read");
	}

	/** Rows of an `INSERT` into the given columns; all physical ones if none are given. */
	write(_context: QueryContext, _columns?: readonly string[], _options?: WriteOptions): Sink | Promise<Sink> {
		throw this.#cannot("Method write");
	}

	/** Columns that an `INSERT` has no values for, and that have no default, are left out of what {@link write} gets. */
	leavesOutColumns(_settings: QueryContext["settings"]): boolean {
		return false;
	}

	/** Exact number of rows, if that is known without reading. */
	totalRows(_settings: QueryContext["settings"]): number | undefined {
		return undefined;
	}

	/** Like {@link totalRows}, which tables cannot give if they have to ask somebody else. */
	async countRows(settings: QueryContext["settings"]): Promise<number | undefined> {
		return this.totalRows(settings);
	}

	/** Like {@link totalRows} for a query with conditions that are only about whole parts. */
	async totalRowsByPartition(_query: SelectQuery, _sets: PreparedSets, _context: QueryContext): Promise<number | undefined> {
		return undefined;
	}

	/** How far the table computes a query on its own. */
	stage(_wanted: Stage, _query: SelectQuery, _context: QueryContext): Stage {
		return "fetch_columns";
	}

	totalBytes(_settings: QueryContext["settings"]): number | undefined {
		return undefined;
	}

	truncate(_context: QueryContext): void | Promise<void> {
		throw new DbError("NOT_IMPLEMENTED", `Truncate is not supported by storage ${this.storageName}`);
	}

	/** Throws if the definition cannot be changed in this way. An engine that takes more than comments overrides it. */
	checkAlter(commands: readonly AlterCommand[], _context: QueryContext, _checkViews: CheckViews): void | Promise<void> {
		this.allowOnly(commands, isCommentChange);
	}

	/** Throws if there is a command that `allowed` is false for. */
	protected allowOnly(commands: readonly AlterCommand[], allowed: (command: AlterCommand) => boolean): void {
		const command = commands.find((one) => !allowed(one));
		if (!command) return;
		throw new DbError("NOT_IMPLEMENTED", `Alter of type '${alterTypeOf(command)}' is not supported by storage ${this.engine}`);
	}

	/** Changes the definition. Comes after {@link checkAlter}. */
	async alter({ metadata, save }: TableChange, _context: QueryContext): Promise<void> {
		await save();
		this.metadata = metadata;
	}

	/** Changes rows. Waits for the end if `mutations_sync` says so. */
	mutate(_commands: readonly MutationCommand[], _context: QueryContext): void | Promise<void> {
		throw new DbError("NOT_IMPLEMENTED", `The current engine ${this.engine} doesn't support mutations`);
	}

	/** Gives rows for `alter_partition_verbose_result`. */
	alterPartitions(
		_commands: readonly PartitionCommand[],
		_context: QueryContext,
	): readonly PartitionResult[] | Promise<readonly PartitionResult[]> {
		throw new DbError("NOT_IMPLEMENTED", `The current engine ${this.engine} doesn't support partitioning`);
	}

	/** Merges parts, or whatever else makes the rows easier to read. Returns false if there was nothing to do. */
	optimize(_request: OptimizeRequest, _context: QueryContext): boolean | Promise<boolean> {
		throw this.#cannot("Method optimize");
	}

	check(_partition: Partition | undefined, _context: QueryContext): readonly CheckResult[] | Promise<readonly CheckResult[]> {
		throw new DbError("NOT_IMPLEMENTED", `Check query is not supported for ${this.engine} storage`);
	}

	/** Called when the table has been made or loaded. */
	startup(): void | Promise<void> {}

	/** Ends background work and writes down what is only in memory, unless the table is about to be dropped. */
	shutdown(_dropping?: boolean): void | Promise<void> {}

	/** Somebody needs the files of the table, which can also be a thread whose query is already over. */
	get isRead(): boolean {
		return false;
	}

	/** Waits until nobody needs the files any more. */
	async whenUnread(): Promise<void> {
		while (this.isRead) await new Promise((wake) => setTimeout(wake, 20));
	}

	/** Removes the data. Comes after {@link shutdown}. */
	drop(): void | Promise<void> {}

	rename(id: TableId): void {
		this.id = id;
	}

	#cannot(what: string): DbError {
		return new DbError("NOT_IMPLEMENTED", `${what} is not supported by storage ${this.storageName}`);
	}
}
