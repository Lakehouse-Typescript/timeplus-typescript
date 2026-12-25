import type { Column } from "../columns/index.ts";
import { ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { Settings } from "../common/settings.ts";
import { backQuote } from "../parser/index.ts";
import { formatSettingsFrom, getSerialization } from "../serialization/index.ts";
import type { DataType } from "../types/index.ts";
import type { DictionaryStructure } from "./structure.ts";

/** Writes values as they stand in a query, by row. */
export function quotedTexts(column: Column, type: DataType): (row: number) => string {
	const serialization = getSerialization(type);
	const settings = formatSettingsFrom(new Settings());
	return (row) => {
		const output = new ByteWriter();
		serialization.writeText("quoted", column, row, output, settings);
		return output.toString();
	};
}

/** Stands in a query for the condition on the keys or the time. */
const PLACEHOLDER = "{condition}";

export interface QuerySource {
	readonly database: string;
	/** Between the database and the table, in PostgreSQL. */
	readonly schema?: string;
	readonly table: string;
	/** Asked instead of the table. */
	readonly query: string;
	readonly where: string;
}

/** How a database wants to be asked. */
export interface QueryStyle {
	/** Puts quotes around names; backticks if it is left out. */
	readonly quote?: (name: string) => string;
	/** Compares keys of several columns with `(a=1 AND b=2) OR …` instead of tuples. */
	readonly withoutTuples?: boolean;
}

/** Writes the queries that a dictionary asks a database. */
export class QueryBuilder {
	readonly #structure: DictionaryStructure;
	readonly #source: QuerySource;
	readonly #quote: (name: string) => string;
	readonly #withoutTuples: boolean;

	constructor(structure: DictionaryStructure, source: QuerySource, { quote = backQuote, withoutTuples = false }: QueryStyle = {}) {
		const { table, query, where } = source;
		if (!table && !query) throw new DbError("UNSUPPORTED_METHOD", "Setting `table` or `query` must be non empty");
		if (query && (table || where)) {
			throw new DbError("UNSUPPORTED_METHOD", "Setting `table` or `where` cannot be used with `query` parameter");
		}
		this.#structure = structure;
		this.#source = source;
		this.#quote = quote;
		this.#withoutTuples = withoutTuples;
	}

	#selectFrom({ withRange, suffix = "" }: { withRange: boolean; suffix?: string }): string {
		const { id, key, range, attributes } = this.#structure;
		const { database, schema, table } = this.#source;
		const columns = [...(id ? [id] : key!), ...(withRange && range ? [range.min, range.max] : []), ...attributes];
		const list = columns.map(({ name, expression }) => (expression ? `(${expression}) AS ${this.#quote(name)}` : this.#quote(name)));
		const place = [database, schema, table].filter((part) => part).map((part) => this.#quote(part!));
		return `SELECT ${list.join(", ")} FROM ${place.join(".")}${suffix}`;
	}

	loadAll(): string {
		const { query, where } = this.#source;
		if (query) return query.replace(PLACEHOLDER, () => "(1 = 1)");
		return `${this.#selectFrom({ withRange: true })}${where && ` WHERE ${where}`};`;
	}

	/** Rows whose `field` is not before the time. */
	loadUpdated(field: string, time: string): string {
		const { query, where } = this.#source;
		const condition = `${field} >= '${time}'`;
		if (!query) return `${this.#selectFrom({ withRange: true })} WHERE ${where && `${where} AND `}${condition};`;
		if (query.includes(PLACEHOLDER)) return query.replace(PLACEHOLDER, () => condition);
		return `${query} WHERE ${condition};`;
	}

	/** Rows of a simple dictionary with the given keys. */
	loadIds(ids: Column): string {
		const { id } = this.#structure;
		if (!id) throw new DbError("UNSUPPORTED_METHOD", "Simple key required for method");
		const { query, where } = this.#source;
		const condition = ids.size === 0 ? "1 = 0" : `${this.#quote(id.name)} IN (${ids.toArray().join(", ")})`;
		if (!query) return `${this.#selectFrom({ withRange: false })} WHERE ${where && `${where} AND `}${condition};`;
		if (query.includes(PLACEHOLDER)) return query.replace(PLACEHOLDER, () => condition);
		return `${query} WHERE ${condition};`;
	}

	#keysCondition(columns: readonly Column[]): string {
		const key = this.#structure.key!;
		const writers = key.map(({ type }, i) => quotedTexts(columns[i]!, type));
		const names = key.map(({ name }) => this.#quote(name));
		const texts = (separator: string, text: (value: string, i: number) => string): string[] =>
			Array.from({ length: columns[0]!.size }, (_, row) => `(${writers.map((write, i) => text(write(row), i)).join(separator)})`);
		if (this.#withoutTuples) return texts(" AND ", (value, i) => `${names[i]}=${value}`).join(" OR ");
		return `(${names.join(", ")}) IN (${texts(", ", (value) => value).join(", ")})`;
	}

	/** The same for a complex key. `suffix` comes after the name of the table. */
	loadKeys(columns: readonly Column[], suffix = ""): string {
		if (!this.#structure.key) throw new DbError("UNSUPPORTED_METHOD", "Composite key required for method");
		const { query, where } = this.#source;
		if (!query) {
			const condition = columns[0]!.size === 0 ? "1 = 0" : this.#keysCondition(columns);
			return `${this.#selectFrom({ withRange: false, suffix })} WHERE ${where ? `(${where}) AND (${condition})` : condition};`;
		}
		const condition = this.#keysCondition(columns);
		if (query.includes(PLACEHOLDER)) return query.replace(PLACEHOLDER, () => condition);
		return `SELECT * FROM (${query}) AS subquery WHERE ${condition};`;
	}
}
