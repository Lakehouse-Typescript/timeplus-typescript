import { randomUuid } from "../common/uuid.ts";
import type { QueryContext } from "../interpreter/context.ts";
import type { CreateQuery } from "../parser/ast.ts";
import type { DefinitionHistories } from "./definition-history.ts";
import type { FormerTables } from "./former-tables.ts";
import type { Table, TableId } from "./table.ts";

/** A named set of tables. */
export interface Database {
	readonly name: string;
	readonly uuid: string;
	/** `Atomic`, `Memory`, … */
	readonly engine: string;
	readonly comment: string;
	/** `CREATE DATABASE …` as `SHOW CREATE` has it. */
	readonly definition: CreateQuery;
	/** Tables by name. A plain map for databases that hold them all; others look them up when asked. */
	table(name: string): Table | undefined;
	/** Names in the order of the alphabet. */
	tableNames(): Iterable<string>;
	/** Absent for databases whose tables are made somewhere else. */
	readonly changes?: DatabaseChanges;
	/**
	 * Only there if another server has the tables: asks it for some of them, or for all if there are no names. `table` and `tableNames`
	 * tell what it found. This runs before each statement that names tables of the database, and whenever a view is started.
	 */
	fetch?(names: ReadonlySet<string> | undefined, context: QueryContext): Promise<void>;
	/** Gets a database of this kind to work. If it is a new one, an error keeps it from being made. */
	open?(context: QueryContext, isNew: boolean): Promise<void>;
	/** Closes the connections. */
	shutdown?(): Promise<void>;
}

/** What `CREATE`, `DROP` and so on do with the tables of a database. */
export interface DatabaseChanges {
	/** Each table has a uuid, which is also the name of the folder with its data. */
	readonly hasUuids: boolean;
	/** Gives a new stream the engine that all of the database have; false if they have none. */
	configure?(query: CreateQuery): boolean;
	/** Folder for the data of a table, without a slash at the end. */
	dataPath(id: TableId): string;
	/** File with the definition of a table; empty if there is none. */
	definitionPath(name: string): string;
	/** The definition of a table, also if it is detached. */
	savedDefinition(name: string): CreateQuery | undefined;
	/** Adds a table and keeps its definition. The user is the one who asks for it. */
	add(table: Table, user?: string): void | Promise<void>;
	/** Brings back a table that was taken out, if that needs nothing but its name. */
	bringBack?(name: string): void | Promise<void>;
	/** Takes a table out; the definition stays, so that it can come back. */
	detach(name: string, permanently: boolean): void | Promise<void>;
	/** Takes a table and its definition out. The data are up to the table. The definition can go to another file as long as they are there. */
	remove(name: string, keepAs?: string): void | Promise<void>;
	rename(table: Table, name: string, user?: string): void | Promise<void>;
	/** Keeps the changed definition of a table. */
	save(table: Table, user?: string): void | Promise<void>;
	/** Throws if there cannot be a new table with the name, which may belong to one that is detached. */
	checkName(name: string): void;
}

/** All databases with their tables. */
export interface Catalog {
	database(name: string): Database | undefined;
	databases(): Iterable<Database>;
	/** Those with tables that another server has. */
	readonly remote: ReadonlyMap<string, Database>;
	/** Finds a database or throws `UNKNOWN_DATABASE`. */
	getDatabase(name: string): Database;
	/** Finds a table; undefined if there is none. */
	find(id: TableId): Table | undefined;
	/** Finds a table or throws `UNKNOWN_DATABASE` or `UNKNOWN_STREAM`. */
	get(id: TableId): Table;
	/** Makes a database, which is kept in a file unless it says otherwise. */
	createDatabase(definition: CreateQuery, isKept?: boolean): Database;
	/** What the file of a database says, which may be detached. */
	savedDatabase(name: string): CreateQuery | undefined;
	/** Takes out a database that has no tables any more. Its definition stays if it is only detached. */
	removeDatabase(name: string, isDetached?: boolean, withLeftovers?: boolean): void;
	renameDatabase(name: string, newName: string): void;
	readonly dependencies: Dependencies;
	readonly histories: DefinitionHistories;
	/** Tables that are gone but still in use. */
	readonly former: FormerTables;
}

/** `CREATE DATABASE name ENGINE = …` without anything else. */
export function databaseDefinition(name: string, engine = "Atomic"): CreateQuery {
	const definition: CreateQuery = {
		kind: "create",
		object: "database",
		database: name,
		storage: { kind: "storage", engine: { kind: "function", name: engine, args: [], noBrackets: true } },
	};
	if (engine === "Atomic") definition.uuid = randomUuid();
	return definition;
}

const keyOf = ({ database, name }: TableId): string => JSON.stringify([database, name]);

/** Which tables cannot do without which others. */
export class Dependencies {
	readonly #needs = new Map<string, readonly TableId[]>();
	readonly #dependents = new Map<string, Map<string, TableId>>();

	set(id: TableId, needs: readonly TableId[]): void {
		this.remove(id);
		if (needs.length === 0) return;
		const key = keyOf(id);
		this.#needs.set(key, needs);
		for (const need of needs) {
			let dependents = this.#dependents.get(keyOf(need));
			if (!dependents) {
				dependents = new Map();
				this.#dependents.set(keyOf(need), dependents);
			}
			dependents.set(key, id);
		}
	}

	remove(id: TableId): void {
		const key = keyOf(id);
		for (const need of this.#needs.get(key) ?? []) this.#dependents.get(keyOf(need))?.delete(key);
		this.#needs.delete(key);
	}

	needs(id: TableId): readonly TableId[] {
		return this.#needs.get(keyOf(id)) ?? [];
	}

	/** Tables that need this one, in the order of their names. */
	dependents(id: TableId): TableId[] {
		const found = [...(this.#dependents.get(keyOf(id))?.values() ?? [])];
		return found.sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1));
	}
}
