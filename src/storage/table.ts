import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { ActionsDag } from "../interpreter/actions.ts";
import type { QueryContext } from "../interpreter/context.ts";
import type { Expression, SelectQuery, SelectUnion, SettingChange } from "../parser/ast.ts";
import type { Chunk } from "../processors/chunk.ts";
import type { SortDescription } from "../processors/descriptions.ts";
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

export interface TableMetadata {
	readonly columns: ColumnsDescription;
	readonly comment: string;
	readonly settings: readonly SettingChange[];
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
	/** Names of columns, subcolumns and virtual columns. The step must give exactly these, in this order. */
	readonly columns: readonly string[];
	readonly context: QueryContext;
	/** The query after analysis. */
	readonly query?: SelectQuery | undefined;
	/** Set if the query is a streaming one. */
	readonly streaming?: StreamingRead | undefined;
	readonly final: boolean;
	readonly sample?: { readonly size: number; readonly offset: number } | undefined;
	readonly prewhere?: PrewhereDescription | undefined;
	/** The conditions that all rows of the result meet; to skip data. The filter step still checks them. */
	readonly filter?: ActionsDag | undefined;
	/** The query sorts by this, or groups by it if `limit` is 0. Rows may come in that order. */
	readonly order?: { readonly columns: SortDescription; readonly limit: number } | undefined;
	/** The query needs no more than this many rows, whichever they are; 0 means all. */
	readonly limit: number;
	readonly maxBlockSize: number;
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
	/** Reads from another system. */
	readonly external?: boolean;
	/** Made by the engine, such as `system.one`. */
	readonly system?: boolean;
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
