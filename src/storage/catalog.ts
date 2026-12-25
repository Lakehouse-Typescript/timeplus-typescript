import type { Table, TableId } from "./table.ts";

/** A named set of tables. */
export interface Database {
	readonly name: string;
	readonly uuid: string;
	/** `Atomic`, `Memory`, `Lazy`, … */
	readonly engine: string;
	readonly comment: string;
	/** Tables by name. A plain map for databases that hold them all; others look them up when asked. */
	table(name: string): Table | undefined;
	/** Names in the order that they were added. */
	tableNames(): Iterable<string>;
}

/** All databases with their tables. */
export interface Catalog {
	database(name: string): Database | undefined;
	databases(): Iterable<Database>;
	/** Finds a table; undefined if there is none. */
	find(id: TableId): Table | undefined;
	/** Finds a table or throws `UNKNOWN_DATABASE` or `UNKNOWN_STREAM`. */
	get(id: TableId): Table;
}
