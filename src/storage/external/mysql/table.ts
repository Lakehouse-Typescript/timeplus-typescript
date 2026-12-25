import type { NameAndType } from "../../../common/block.ts";
import { DbError } from "../../../common/errors.ts";
import type { Host } from "../../../connectors/host.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import type { PlanStep } from "../../../processors/plan.ts";
import { formatSettingsFrom } from "../../../serialization/index.ts";
import { types } from "../../../types/index.ts";
import type { ColumnsDescription } from "../../columns.ts";
import { pickColumns, readWithSources } from "../../rows-table.ts";
import type { ReadRequest, Sink, Table } from "../../table.ts";
import { databaseAddresses } from "../databases/addresses.ts";
import { type Dialect, queryFor } from "../databases/push-down.ts";
import { plainType } from "../databases/values.ts";
import { ExternalTable, registerExternalTableType } from "../table.ts";
import { fetchColumns, quoteText } from "./columns.ts";
import { MySqlPool } from "./pool.ts";
import { MySqlSource } from "./rows.ts";
import { backQuoteForMySql, MySqlSink } from "./sink.ts";

export const DEFAULT_POOL_SIZE = 16;

const dialect: Dialect = { name: backQuoteForMySql, text: quoteText };

/** A table over there. */
export interface MySqlPlace {
	readonly pool: MySqlPool;
	readonly database: string;
	readonly table: string;
	/** `REPLACE` instead of `INSERT`. */
	readonly replaces?: boolean;
	/** What comes behind `ON DUPLICATE KEY`. */
	readonly onDuplicate?: string;
	/** Uses connections for one query only. */
	readonly closes?: boolean;
}

const nameOf = ({ database, table }: MySqlPlace): string => `${database && `${backQuoteForMySql(database)}.`}${backQuoteForMySql(table)}`;

/** Its columns, or an error if there is no such table. */
export async function columnsAt(place: MySqlPlace, { settings }: QueryContext): Promise<ColumnsDescription> {
	const { pool, database, table } = place;
	const columns = (await fetchColumns(pool, database, [table], settings)).get(table);
	if (!columns) throw new DbError("UNKNOWN_STREAM", `MySQL table ${database && nameOf(place)} doesn't exist.`);
	return columns;
}

/** `table` is the one of this server that stands for the other. */
export function readFrom(place: MySqlPlace, table: Table, request: ReadRequest): PlanStep {
	const { settings, engine } = request.context;
	const query = queryFor({ table, from: nameOf(place), dialect, request });
	// Names of enums come as text.
	const header: NameAndType[] = pickColumns(table, request.columns).map(({ name, type }) => ({
		name,
		type: plainType(type).id.startsWith("enum") ? types.string : type,
	}));
	const source = (): MySqlSource =>
		new MySqlSource(place.pool, {
			header,
			query,
			timeZone: engine.timeZone,
			maxRows: settings.number("external_storage_max_read_rows") || request.maxBlockSize,
			maxBytes: settings.number("external_storage_max_read_bytes"),
			closes: place.closes ?? false,
		});
	return readWithSources(table, request, header, source, { processor: "MySQL" });
}

export async function writeTo(place: MySqlPlace, header: readonly NameAndType[], { settings }: QueryContext): Promise<Sink> {
	return new MySqlSink(await place.pool.take(), {
		header: [...header],
		into: nameOf(place),
		replaces: place.replaces ?? false,
		onDuplicate: place.onDuplicate ?? "",
		maxRows: settings.number("mysql_max_rows_to_insert"),
		settings: formatSettingsFrom(settings),
	});
}

/** The connector of the engine; browsers have none. */
export function networkOf({ engine: { host } }: QueryContext, what: string): Host {
	if (!host) throw new DbError("NOT_IMPLEMENTED", `There is no network to reach ${what} with`);
	return host;
}

class MySqlTable extends ExternalTable {
	#opened: MySqlPlace | undefined;

	get #place(): MySqlPlace {
		if (this.#opened) return this.#opened;
		const { settings } = this;
		const { engine, settings: defaults } = this.context;
		const database = settings.string("database");
		const [user, password] = [settings.string("user"), settings.string("password")];
		const addresses = databaseAddresses(settings.string("address"), 1, 3306);
		const options = {
			size: settings.isChanged("pooled_connections") ? settings.number("pooled_connections") : DEFAULT_POOL_SIZE,
			connectTimeout: defaults.number("external_storage_connect_timeout_sec") * 1000,
			timeout: defaults.number("external_storage_rw_timeout_sec") * 1000,
		};
		const pool = new MySqlPool(
			networkOf(this.context, "MySQL"),
			addresses.map((address) => ({ ...address, user, password, database, priority: 0 })),
			options,
			(text) => engine.log("warning", "MySQL", text),
		);
		this.#opened = {
			pool,
			database,
			table: settings.isChanged("table") ? settings.string("table") : this.id.name,
			replaces: settings.bool("replace_query"),
			onDuplicate: settings.string("on_duplicate_clause"),
			closes: true,
		};
		return this.#opened;
	}

	protected override async fetchColumns(): Promise<ColumnsDescription> {
		return columnsAt(this.#place, this.context);
	}

	override read(request: ReadRequest): PlanStep {
		return readFrom(this.#place, this, request);
	}

	override leavesOutColumns(): boolean {
		return true;
	}

	override write(context: QueryContext, names?: readonly string[]): Promise<Sink> {
		return writeTo(this.#place, pickColumns(this, names ?? this.metadata.columns.physical.map(({ name }) => name)), context);
	}

	override shutdown(dropping?: boolean): void | Promise<void> {
		this.#opened?.pool.close();
		return super.shutdown(dropping);
	}
}

registerExternalTableType("mysql", { create: (given) => new MySqlTable(given) });
