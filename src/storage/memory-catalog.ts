import { DbError } from "../common/errors.ts";
import { backQuoteIfNeeded } from "../parser/index.ts";
import type { Catalog, Database } from "./catalog.ts";
import type { Table, TableId } from "./table.ts";

/** Tables in the order in which they were added, all there from the start. */
export class MemoryDatabase implements Database {
	readonly name: string;
	readonly uuid: string;
	readonly engine: string;
	readonly comment: string;
	readonly #tables = new Map<string, Table>();

	constructor(name: string, options: { uuid?: string; engine?: string; comment?: string } = {}) {
		this.name = name;
		this.uuid = options.uuid ?? "00000000-0000-0000-0000-000000000000";
		this.engine = options.engine ?? "Memory";
		this.comment = options.comment ?? "";
	}

	table(name: string): Table | undefined {
		return this.#tables.get(name);
	}

	tableNames(): Iterable<string> {
		return this.#tables.keys();
	}

	add(...tables: Table[]): void {
		for (const table of tables) this.#tables.set(table.id.name, table);
	}

	remove(name: string): boolean {
		return this.#tables.delete(name);
	}
}

/** Finds tables in databases, and says what is wrong if there are none. */
export class MemoryCatalog implements Catalog {
	readonly #databases = new Map<string, Database>();

	add(...databases: Database[]): void {
		for (const database of databases) this.#databases.set(database.name, database);
	}

	remove(name: string): void {
		this.#databases.delete(name);
	}

	database(name: string): Database | undefined {
		return this.#databases.get(name);
	}

	databases(): Iterable<Database> {
		return this.#databases.values();
	}

	find({ database, name }: TableId): Table | undefined {
		return this.#databases.get(database)?.table(name);
	}

	get(id: TableId): Table {
		const database = this.#databases.get(id.database);
		if (!database) throw new DbError("UNKNOWN_DATABASE", `Database ${backQuoteIfNeeded(id.database)} doesn't exist`);
		const table = database.table(id.name);
		if (table) return table;
		throw new DbError("UNKNOWN_STREAM", `Stream ${backQuoteIfNeeded(id.database)}.${backQuoteIfNeeded(id.name)} doesn't exist`);
	}
}
