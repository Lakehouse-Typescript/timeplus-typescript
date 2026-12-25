import { DbError, toDbError } from "../../../common/errors.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { evaluateOrName } from "../../../interpreter/evaluate.ts";
import type { Expression, LiteralValue } from "../../../parser/ast.ts";
import { collectionOf } from "../../collection-arguments.ts";
import { registerDatabaseEngine } from "../database.ts";
import { databaseAddresses } from "../databases/addresses.ts";
import { addressIn, addressOf, type DatabaseAddress, ForeignDatabase, type RowAccess, textOf } from "../databases/database.ts";
import { fetchColumns, fetchTables, missingTable } from "./columns.ts";
import type { PostgresPool } from "./pool.ts";
import { type PostgresPlace, postgresPool, readFrom, writeTo } from "./table.ts";

/** `CREATE DATABASE … ENGINE = PostgreSQL('host:port', 'database', 'user', 'password'[, 'schema'[, use_table_cache]])`. */

const optionalKeys = ["addresses_expr", "host", "hostname", "on_conflict", "port", "schema", "use_table_cache"];
const usage = "PostgreSQL Database require `host:port`, `database_name`, `username`, `password`[, `schema` = , `use_table_cache` = 0";

/** How many tables are asked for at the same time. */
const parallel = 8;

interface PlaceOptions {
	/** Empty for the default one. There can be several with commas between them. */
	readonly schema: string;
	readonly onConflict: string;
	/** Tables keep the columns that they had when they were first seen. */
	readonly keepsTables: boolean;
}

interface Place extends PlaceOptions {
	readonly pool: PostgresPool;
	readonly database: string;
}

/** The number of an argument for a flag. */
function flagOf(literal: LiteralValue): boolean {
	if (literal.type === "uint64" || literal.type === "bool") return Number(literal.value) !== 0;
	throw new DbError("BAD_GET", `Bad get: has ${literal.type}, requested UInt64`);
}

async function addressFrom(args: Expression[], context: QueryContext): Promise<DatabaseAddress & PlaceOptions> {
	if (args.length < 4 || args.length > 6) throw new DbError("BAD_ARGUMENTS", usage);
	const values: LiteralValue[] = [];
	for (const [i, argument] of args.entries()) {
		const value = await evaluateOrName(argument, context);
		args[i] = { kind: "literal", value };
		values.push(value);
	}
	const [address, database, user, password] = values.slice(0, 4).map(textOf) as [string, string, string, string];
	// The flag could once stand in the place of the schema.
	const [, , , , fifth, sixth] = values;
	const isOldForm = fifth !== undefined && fifth.type !== "string";
	const flag = isOldForm ? fifth : sixth;
	const most = context.settings.number("glob_expansion_max_elements");
	return {
		...addressOf({ addresses: databaseAddresses(address, most, 5432), database, user, password }),
		schema: fifth && !isOldForm ? textOf(fifth) : "",
		onConflict: "",
		keepsTables: flag !== undefined && flagOf(flag),
	};
}

class PostgresDatabase extends ForeignDatabase<Place> {
	readonly engine = "PostgreSQL";
	protected readonly refusal = "PostgreSQL database engine does not support create table";
	/** The database over there, with its schema. */
	#label = "";

	protected async configure(context: QueryContext): Promise<Place> {
		const { args } = this.definition.storage!.engine!;
		const collection = await collectionOf(args, context);
		const { servers, ...rest } = collection
			? {
					...addressIn(collection, optionalKeys, context, 5432),
					schema: collection.get("schema") ?? "",
					onConflict: collection.get("on_conflict") ?? "",
					keepsTables: Number(collection.get("use_table_cache") ?? 0) !== 0,
				}
			: await addressFrom(args, context);
		this.#label = rest.schema ? `${rest.database}.${rest.schema}` : rest.database;
		return { ...rest, pool: postgresPool(context, servers, context.settings.number("postgresql_connection_pool_size")) };
	}

	protected rowsOf({ pool, schema, onConflict }: Place, table: string): RowAccess {
		const place: PostgresPlace = { pool, schema, table, onConflict };
		return {
			leavesOutColumns: false,
			read: (own, request) => readFrom(place, own, request),
			write: (header, _context, options) => writeTo(place, header, options),
		};
	}

	protected missing(table: string): DbError {
		return new DbError("UNKNOWN_TABLE", `PostgreSQL table ${this.#label}.${table} does not exist`);
	}

	/** Gives false if there is no such table. */
	async #fetchTable(place: Place, name: string, { settings }: QueryContext): Promise<boolean> {
		const columns = await fetchColumns(place.pool, place.schema, name, settings);
		if (!columns) this.tables.delete(name);
		else if (!place.keepsTables || !this.tables.has(name)) this.tables.set(name, this.makeTable(place, name, columns));
		return columns !== undefined;
	}

	async #fetchAll(context: QueryContext): Promise<void> {
		const place = await this.place();
		const names = await fetchTables(place.pool, place.schema);
		const all = new Set(names);
		for (const name of this.hidden) if (!all.has(name)) this.show(name);
		const next = names.values();
		const work = async (): Promise<void> => {
			for (const name of next) {
				if (!(await this.#fetchTable(place, name, context))) throw missingTable(place.schema, name);
			}
		};
		await Promise.all(Array.from({ length: parallel }, work));
		this.listed = all;
	}

	async fetch(names: ReadonlySet<string> | undefined, context: QueryContext): Promise<void> {
		if (names) {
			const place = await this.place();
			await Promise.all(Array.from(names, (name) => this.#fetchTable(place, name, context)));
			return;
		}
		try {
			await this.#fetchAll(context);
		} catch (error) {
			if (!context.settings.bool("get_tables_ignore_error")) throw error;
			this.home.log("error", `DatabasePostgreSQL(${this.name})`, toDbError(error).display());
			this.listed = [];
		}
	}

	protected override detach(name: string, permanently: boolean): void {
		if (permanently) throw new DbError("NOT_IMPLEMENTED", "There is no DETACH TABLE PERMANENTLY query for DatabasePostgreSQL");
		super.detach(name, permanently);
	}

	async shutdown(): Promise<void> {
		(await this.place().catch(() => undefined))?.pool.close();
	}
}

registerDatabaseEngine("PostgreSQL", (definition, engine) => new PostgresDatabase(definition, engine, ".removed"));
