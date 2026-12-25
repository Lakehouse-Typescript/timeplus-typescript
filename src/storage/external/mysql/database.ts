import { DbError, toDbError } from "../../../common/errors.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { evaluateOrName } from "../../../interpreter/evaluate.ts";
import { settingText } from "../../../interpreter/setting-changes.ts";
import type { Expression, SettingChange } from "../../../parser/ast.ts";
import { types } from "../../../types/index.ts";
import { collectionOf } from "../../collection-arguments.ts";
import { EngineSettings } from "../../storage-settings.ts";
import { registerDatabaseEngine } from "../database.ts";
import { databaseAddresses } from "../databases/addresses.ts";
import { addressIn, addressOf, type DatabaseAddress, ForeignDatabase, type RowAccess, textOf } from "../databases/database.ts";
import { networkOf } from "../databases/network.ts";
import { fetchColumns, quoteText } from "./columns.ts";
import { MySqlPool } from "./pool.ts";
import { allRows } from "./rows.ts";
import { type MySqlPlace, readFrom, writeTo } from "./table.ts";

/** `CREATE DATABASE … ENGINE = MySQL('host:port', 'database', 'user', 'password')`. */

const defaults = {
	connection_pool_size: 16,
	connection_max_tries: 3,
	connection_wait_timeout: 5,
	connection_auto_close: 1,
	connect_timeout: 10,
	read_write_timeout: 300,
};
/** Which types become more than text. */
const typeSupport = "mysql_datatypes_support_level";

/** Keys of a named collection that may be missing, in the order in which Proton names them. */
const optionalKeys = [
	...["connect_timeout", "connection_auto_close", "connection_max_tries", "connection_pool_size", "connection_wait_timeout"],
	...["addresses_expr", "host", "hostname", typeSupport, "on_duplicate_clause", "port", "read_write_timeout", "replace_query"],
];

interface Place {
	readonly pool: MySqlPool;
	readonly database: string;
	readonly support: string;
}

async function addressFrom(args: Expression[], context: QueryContext): Promise<DatabaseAddress> {
	if (args.length !== 4) {
		const message = "MySQL database require mysql_hostname, mysql_database_name, mysql_username, mysql_password arguments.";
		throw new DbError("BAD_ARGUMENTS", message);
	}
	args[1] = { kind: "literal", value: await evaluateOrName(args[1]!, context) };
	const [address, database, user, password] = args.map((argument) => {
		if (argument.kind === "literal") return textOf(argument.value);
		throw new DbError("BAD_ARGUMENTS", "Database engine MySQL requested literal argument.");
	}) as [string, string, string, string];
	const most = context.settings.number("glob_expansion_max_elements");
	return addressOf({ addresses: databaseAddresses(address, most, 3306), database, user, password });
}

class MySqlDatabase extends ForeignDatabase<Place> {
	readonly engine = "MySQL";
	protected readonly refusal =
		"MySQL database engine does not support create table. for tables that were detach or dropped before, " +
		"you can use attach to add them back to the MySQL database";
	/** When each table was made over there. */
	readonly #times = new Map<string, string>();
	#database = "";

	protected async configure(context: QueryContext): Promise<Place> {
		const storage = this.definition.storage!;
		const { args } = storage.engine!;
		const collection = await collectionOf(args, context);
		const address = collection ? addressIn(collection, optionalKeys, context, 3306) : await addressFrom(args, context);
		const given: SettingChange[] = [];
		for (const name of [...Object.keys(defaults), typeSupport]) {
			const value = collection?.get(name);
			if (value !== undefined) given.push({ name, value: { type: "string", value } });
		}
		// The setting of the query goes into the definition, so that the types stay the same.
		const support = context.settings.string(typeSupport);
		if (support !== "" && !storage.settings?.some(({ name }) => name === typeSupport)) {
			storage.settings = [...(storage.settings ?? []), { name: typeSupport, value: { type: "string", value: support } }];
		}
		given.push(...(storage.settings ?? []));
		const known = context.settings.clone();
		for (const { name, value } of given) if (name === typeSupport) known.set(typeSupport, settingText(value));
		const settings = new EngineSettings(
			defaults,
			"MySQL",
			given.filter(({ name }) => name !== typeSupport),
		);
		const pool = new MySqlPool(
			networkOf(context, "MySQL"),
			address.servers,
			{
				size: settings.get("connection_pool_size"),
				tries: settings.get("connection_max_tries"),
				patience: settings.get("connection_wait_timeout") * 1000,
				connectTimeout: settings.get("connect_timeout") * 1000,
				timeout: settings.get("read_write_timeout") * 1000,
			},
			(text) => this.home.log("warning", "MySQL", text),
		);
		this.#database = address.database;
		return { pool, database: address.database, support: known.string(typeSupport) };
	}

	override async open(context: QueryContext, isNew: boolean): Promise<void> {
		await super.open(context, isNew);
		if (!isNew) return;
		try {
			await this.fetch(undefined, context);
		} catch (error) {
			throw new DbError("CANNOT_CREATE_DATABASE", `Cannot create MySQL database, because ${toDbError(error).display()},`);
		}
	}

	protected rowsOf({ pool, database }: Place, table: string): RowAccess {
		const place: MySqlPlace = { pool, database, table, closes: true };
		return {
			leavesOutColumns: true,
			read: (own, request) => readFrom(place, own, request),
			write: (header, context) => writeTo(place, header, context),
		};
	}

	protected missing(table: string): DbError {
		return new DbError("UNKNOWN_STREAM", `MySQL table ${this.#database}.${table} doesn't exist.`);
	}

	/** Asks for the columns of tables that are new, or that were made again. */
	async fetch(names: ReadonlySet<string> | undefined, context: QueryContext): Promise<void> {
		const place = await this.place();
		const { pool, database } = place;
		const which = names ? ` AND TABLE_NAME IN (${[...names].map(quoteText).join(",")})` : "";
		const query = `SELECT TABLE_NAME AS table_name, CREATE_TIME AS modification_time FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ${quoteText(database)}${which}`;
		const header = ["table_name", "modification_time"].map((name) => ({ name, type: types.string }));
		const times = new Map<string, string>();
		for (const { columns, rows } of await allRows(pool, { header, query, timeZone: "UTC", maxRows: 65_536 })) {
			for (let row = 0; row < rows; row++) times.set(columns[0]!.get(row) as string, columns[1]!.get(row) as string);
		}
		for (const name of names ?? this.tables.keys()) if (!times.has(name)) this.tables.delete(name);
		const settings = context.settings.clone();
		settings.set(typeSupport, place.support);
		const wanted = [...times.keys()].filter((name) => !this.tables.has(name) || this.#times.get(name) !== times.get(name));
		for (const [name, columns] of await fetchColumns(pool, database, wanted, settings)) {
			this.tables.set(name, this.makeTable(place, name, columns));
			this.#times.set(name, times.get(name)!);
		}
		if (!names) this.listed = times.keys();
	}

	async shutdown(): Promise<void> {
		(await this.place().catch(() => undefined))?.pool.close();
	}
}

registerDatabaseEngine("MySQL", (definition, engine) => new MySqlDatabase(definition, engine, ".remove_flag"));
