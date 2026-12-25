import type { CreateQuery } from "../../parser/ast.ts";
import { type Database, databaseDefinition } from "../catalog.ts";
import type { Table } from "../table.ts";

/** A database whose tables are made by the engine itself. Statements cannot change it. */
export class SystemDatabase implements Database {
	readonly name: string;
	readonly definition: CreateQuery;
	readonly engine = "Atomic";
	readonly comment = "";
	readonly #tables = new Map<string, Table>();

	constructor(name: string, tables: readonly Table[] = []) {
		this.name = name;
		this.definition = databaseDefinition(name);
		this.add(...tables);
	}

	get uuid(): string {
		return this.definition.uuid!;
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
}
