import { NO_UUID } from "../../common/uuid.ts";
import type { Engine, QueryContext } from "../../interpreter/context.ts";
import type { CreateQuery } from "../../parser/ast.ts";
import type { Database, DatabaseChanges } from "../catalog.ts";
import type { Table } from "../table.ts";

/** Databases with tables that another server has. */

/** Makes a database from its definition. That must not need the other server, which may be away when the engine starts. */
export type DatabaseMaker = (definition: CreateQuery, engine: Engine) => Database;

const makers = new Map<string, DatabaseMaker>();

/** Adds an engine for databases. Its file has to be imported in `src/storage/engines/external-database.ts`. */
export function registerDatabaseEngine(name: string, make: DatabaseMaker): void {
	makers.set(name, make);
}

export function databaseMakers(engine: Engine): Record<string, (definition: CreateQuery) => Database> {
	return Object.fromEntries(Array.from(makers, ([name, make]) => [name, (definition: CreateQuery) => make(definition, engine)]));
}

/** A database that knows the tables that it has asked for. */
export abstract class RemoteDatabase implements Database {
	readonly name: string;
	readonly uuid = NO_UUID;
	readonly definition: CreateQuery;
	abstract readonly engine: string;
	/** Undefined if the tables cannot be changed from here. */
	abstract readonly changes?: DatabaseChanges;
	protected readonly tables = new Map<string, Table>();

	constructor(definition: CreateQuery) {
		this.name = definition.database!;
		this.definition = definition;
	}

	get comment(): string {
		return this.definition.comment ?? "";
	}

	table(name: string): Table | undefined {
		return this.tables.get(name);
	}

	tableNames(): Iterable<string> {
		return [...this.tables.keys()].sort();
	}

	/** Brings `tables` up to date: those with the names, or all. */
	abstract fetch(names: ReadonlySet<string> | undefined, context: QueryContext): Promise<void>;
}
