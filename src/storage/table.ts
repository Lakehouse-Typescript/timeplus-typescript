import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { findHints } from "../common/hints.ts";
import type { ActionsDag } from "../interpreter/actions.ts";
import type { QueryContext } from "../interpreter/context.ts";
import type { Stage } from "../interpreter/query.ts";
import type { PreparedSet, PreparedSets } from "../interpreter/set.ts";
import type { TableJoin } from "../interpreter/table-join.ts";
import type {
	ConstraintDeclaration,
	Expression,
	IndexDeclaration,
	LiteralValue,
	ProjectionDeclaration,
	SelectQuery,
	SelectUnion,
	SettingChange,
	TtlElement,
} from "../parser/ast.ts";
import type { Chunk } from "../processors/chunk.ts";
import type { AggregateDescription, JoinDescription, SortDescription } from "../processors/descriptions.ts";
import type { JoinSide } from "../processors/join/join.ts";
import type { PlanStep } from "../processors/plan.ts";
import type { DataType } from "../types/index.ts";
import type { ColumnsDescription } from "./columns.ts";

export interface TableId {
	readonly database: string;
	readonly name: string;
	readonly uuid?: string | undefined;
}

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
	/** `seek_to`: `latest`, `earliest`, a time in milliseconds, or a sequence number for each shard. */
	readonly seekTo: string;
	/** Read what the columnar part has, and go on with the log after that. */
	readonly backfill: boolean;
	/** Rows must come in the order of their event time while old ones are read. */
	readonly inOrder: boolean;
	/** Column with the event time. */
	readonly timeColumn?: string | undefined;
	/** Give changelog rows with `_tp_delta`, for streams that have them. */
	readonly changelog: boolean;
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
	readonly final: boolean;
	readonly sample?: { readonly size: number; readonly offset: number } | undefined;
	readonly prewhere?: PrewhereDescription | undefined;
	/** The query sorts by this, or groups by it if `limit` is 0. Rows may come in that order. */
	readonly order?: { readonly columns: SortDescription; readonly limit: number } | undefined;
	/** The query needs no more than this many rows, whichever they are; 0 means all. */
	readonly limit: number;
	/** The same, but only for rows that meet the condition of the query; for tables that can tell exactly which rows do. */
	readonly limitAfterFilter: number;
	readonly maxBlockSize: number;
	/** How far the table has to compute the query; the same that {@link Table.stage} gave. */
	readonly stage: Stage;
	/** Reads with one thread, as far as `EXPLAIN PIPELINE` is concerned. */
	readonly singleStream: boolean;
}

/** Takes the rows of an `INSERT`. */
export interface Sink {
	/** Columns that chunks must have. */
	readonly header: Header;
	write(chunk: Chunk): void | Promise<void>;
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
	/** Can be read as a never ending stream. */
	readonly streaming?: boolean;
	readonly partitions?: boolean;
	readonly ttl?: boolean;
	readonly mutations?: boolean;
	/** `count()` without a condition can be answered from {@link Table.totalRows}. */
	readonly trivialCount?: boolean;
	/** Conditions `x IN (…)` can use an index. */
	readonly indexForIn?: boolean;
	/** Rows can be looked up by single keys, for joins. */
	readonly keyValue?: boolean;
	/** Reads from another system. */
	readonly external?: boolean;
	/** Made by the engine, such as `system.one`. */
	readonly system?: boolean;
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

/** A stream, table, view, dictionary or external thing that queries can name. */
export abstract class Table {
	id: TableId;
	metadata: TableMetadata;
	/** `CREATE …` in the form that `SHOW CREATE` prints. */
	createStatement: string | undefined;

	constructor(id: TableId, metadata: TableMetadata) {
		this.id = id;
		this.metadata = metadata;
	}

	/** Name of the engine as in `system.tables`, for example `MergeTree`. */
	abstract readonly engine: string;

	get features(): TableFeatures {
		return {};
	}

	/** Columns that every table of this kind has without being asked, such as `_part`. */
	get virtuals(): readonly NameAndType[] {
		return [];
	}

	get semantic(): StorageSemantic {
		return "append";
	}

	/** What queries see. Differs from {@link metadata} for materialized views, whose rows are in another table. */
	get queryMetadata(): TableMetadata {
		return this.metadata;
	}

	/** A `SELECT` from it does not end, unless it says `table(…)`. */
	readsForever(_context: QueryContext): boolean {
		return this.features.streaming ?? false;
	}

	/** Stands for a subquery or a view inside of a table function such as `tumble`. */
	get proxiesQuery(): boolean {
		return false;
	}

	/** The query that the table stands for, if it is a view. Conditions on the view can go into it. */
	get inlineQuery(): SelectUnion | undefined {
		return undefined;
	}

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

	/** Columns that a time window over the table needs, whether or not the query asks for them. */
	get windowColumns(): readonly string[] {
		return [];
	}

	/** Names of columns that look like a name that is not there. */
	columnHints(name: string): string[] {
		const names = Array.from(this.queryMetadata.columns, (column) => column.name).filter((other) => !other.includes("."));
		return findHints(name, names);
	}

	/** Adds the step that reads the table. */
	read(_request: ReadRequest): PlanStep | Promise<PlanStep> {
		throw this.#cannot("Method read");
	}

	/** Rows of an `INSERT` into the given columns; all physical ones if none are given. */
	write(_context: QueryContext, _columns?: readonly string[]): Sink | Promise<Sink> {
		throw this.#cannot("Method write");
	}

	/** Exact number of rows, if that is known without reading. */
	totalRows(_settings: QueryContext["settings"]): number | undefined {
		return undefined;
	}

	/** Like {@link totalRows} for a query with conditions that only depend on the partition. */
	totalRowsByPartition(_query: SelectQuery, _sets: PreparedSets, _context: QueryContext): number | undefined {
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
		throw new DbError("NOT_IMPLEMENTED", `Truncate is not supported by storage ${this.engine}`);
	}

	/** Called when the table has been made or loaded. */
	startup(): void | Promise<void> {}

	/** Ends background work and writes down what is only in memory. */
	shutdown(): void | Promise<void> {}

	/** Removes the data. Comes after {@link shutdown}. */
	drop(): void | Promise<void> {}

	rename(id: TableId): void {
		this.id = id;
	}

	#cannot(what: string): DbError {
		return new DbError("NOT_IMPLEMENTED", `${what} is not supported by storage ${this.engine}`);
	}
}
