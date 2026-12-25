import type { Header } from "../common/block.ts";
import { DbError, toDbError } from "../common/errors.ts";
import { NO_UUID } from "../common/uuid.ts";
import type { CreateQuery } from "../parser/ast.ts";
import { backQuoteIfNeeded, parseStatement } from "../parser/index.ts";
import type { Database } from "../storage/catalog.ts";
import { ColumnsDescription } from "../storage/columns.ts";
import { metadataOf } from "../storage/rows-table.ts";
import type { Table } from "../storage/table.ts";
import type { DictionaryEntry, DictionaryLoader } from "./loader.ts";
import { DictionaryAlias } from "./table.ts";

/** Shows all dictionaries as tables, for `ENGINE = Dictionary`. */
export class DictionaryDatabase implements Database {
	readonly name: string;
	readonly uuid = NO_UUID;
	readonly engine = "Dictionary";
	readonly definition: CreateQuery;
	readonly #dictionaries: DictionaryLoader;

	constructor(definition: CreateQuery, dictionaries: DictionaryLoader) {
		this.name = definition.database!;
		this.definition = definition;
		this.#dictionaries = dictionaries;
	}

	get comment(): string {
		return this.definition.comment ?? "";
	}

	table(name: string): Table | undefined {
		for (const entry of this.#dictionaries.entries) if (entry.name === name) return this.#show(entry, name);
		return undefined;
	}

	tableNames(): Iterable<string> {
		return Array.from(this.#dictionaries.entries, (entry) => entry.name).sort();
	}

	#show(entry: DictionaryEntry, name: string): Table {
		const columns = this.#columnsOf(entry);
		const [database, table] = [this.name, name].map(backQuoteIfNeeded);
		const list = columns.map((column) => `${backQuoteIfNeeded(column.name)} ${column.type.name}`).join(", ");
		const alias = new DictionaryAlias({ database: this.name, name }, metadataOf(ColumnsDescription.of(columns)), name, []);
		alias.definition = parseStatement(`CREATE STREAM ${database}.${table} (${list}) ENGINE = Dictionary(${table})`) as CreateQuery;
		return alias;
	}

	#columnsOf(entry: DictionaryEntry): Header {
		try {
			return entry.structure.tableHeader;
		} catch (error) {
			const { codeName, message } = toDbError(error);
			throw new DbError(codeName, `Error while loading dictionary '${this.name}.${entry.name}': DB::Exception: ${message}`);
		}
	}
}
