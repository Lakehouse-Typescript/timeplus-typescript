import type { NameAndType } from "../../../common/block.ts";
import type { Settings } from "../../../common/settings.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import type { PlanStep } from "../../../processors/plan.ts";
import { types } from "../../../types/index.ts";
import type { ColumnsDescription } from "../../columns.ts";
import { pickColumns, readWithSources } from "../../rows-table.ts";
import type { ReadRequest, Sink, Table, WriteOptions } from "../../table.ts";
import { databaseAddresses } from "../databases/addresses.ts";
import { DEFAULT_POOL_SIZE, networkOf } from "../databases/network.ts";
import { type Dialect, queryFor } from "../databases/push-down.ts";
import { plainType } from "../databases/values.ts";
import { ExternalTable, registerExternalTableType } from "../table.ts";
import { fetchColumns, missingTable, quoteName, quoteText } from "./columns.ts";
import { PostgresPool, type PostgresPoolOptions, type PostgresServer } from "./pool.ts";
import { PostgresSource } from "./rows.ts";
import { PostgresSink } from "./sink.ts";

const dialect: Dialect = { name: quoteName, text: (text) => (text.includes("\0") ? undefined : quoteText(text)) };

/** A table over there. */
export interface PostgresPlace {
	readonly pool: PostgresPool;
	/** Empty for the default one. */
	readonly schema: string;
	readonly table: string;
	/** Such as `ON CONFLICT DO NOTHING`. */
	readonly onConflict?: string;
}

const nameOf = ({ schema, table }: PostgresPlace): string => `${schema && `${quoteName(schema)}.`}${quoteName(table)}`;

/** Opens connections as the settings of a query want it. */
export function postgresPool(context: QueryContext, servers: readonly PostgresServer[], size: number): PostgresPool {
	const { engine, settings } = context;
	const options: PostgresPoolOptions = { size, ...poolSettings(settings) };
	return new PostgresPool(networkOf(context, "PostgreSQL"), servers, options, (text) => engine.log("warning", "PostgreSQL", text));
}

export const poolSettings = (settings: Settings): Omit<PostgresPoolOptions, "size"> => ({
	patience: settings.number("postgresql_connection_pool_wait_timeout"),
	tries: settings.number("postgresql_connection_pool_retries"),
	closes: settings.bool("postgresql_connection_pool_auto_close_connection"),
	connectTimeout: settings.number("postgresql_connection_attempt_timeout") * 1000,
});

/** Its columns, or an error if there is no such table. */
export async function columnsAt({ pool, schema, table }: PostgresPlace, { settings }: QueryContext): Promise<ColumnsDescription> {
	const columns = await fetchColumns(pool, schema, table, settings);
	if (!columns) throw missingTable(schema, table);
	return columns;
}

/** `table` is the one of this server that stands for the other. */
export function readFrom(place: PostgresPlace, table: Table, request: ReadRequest): PlanStep {
	const query = queryFor({ table, from: nameOf(place), dialect, request });
	// Names of enums come as text.
	const header: NameAndType[] = pickColumns(table, request.columns).map(({ name, type }) => ({
		name,
		type: plainType(type).id.startsWith("enum") ? types.string : type,
	}));
	const source = (): PostgresSource => new PostgresSource(place.pool, { header, query, maxRows: request.maxBlockSize });
	return readWithSources(table, request, header, source, { processor: "PostgreSQL" });
}

export const writeTo = (place: PostgresPlace, header: readonly NameAndType[], { streaming = false }: WriteOptions = {}): Sink =>
	new PostgresSink(place.pool, { header: [...header], into: nameOf(place), onConflict: place.onConflict ?? "", streaming });

class PostgresTable extends ExternalTable {
	#opened: PostgresPlace | undefined;

	get #place(): PostgresPlace {
		if (this.#opened) return this.#opened;
		const { settings } = this;
		const [user, password, database] = [settings.string("user"), settings.string("password"), settings.string("database")];
		const addresses = databaseAddresses(settings.string("address"), 1, 5432);
		const servers = addresses.map((address) => ({ ...address, user, password, database, priority: 0 }));
		const size = settings.isChanged("pooled_connections") ? settings.number("pooled_connections") : DEFAULT_POOL_SIZE;
		this.#opened = {
			pool: postgresPool(this.context, servers, size),
			schema: settings.string("schema"),
			table: settings.isChanged("table") ? settings.string("table") : this.id.name,
			onConflict: settings.string("on_conflict"),
		};
		return this.#opened;
	}

	protected override async fetchColumns(): Promise<ColumnsDescription> {
		return columnsAt(this.#place, this.context);
	}

	override read(request: ReadRequest): PlanStep {
		return readFrom(this.#place, this, request);
	}

	override async write(_context: QueryContext, _names?: readonly string[], options?: WriteOptions): Promise<Sink> {
		const names = this.metadata.columns.physical.map(({ name }) => name);
		return writeTo(this.#place, pickColumns(this, names), options);
	}

	override shutdown(dropping?: boolean): void | Promise<void> {
		this.#opened?.pool.close();
		return super.shutdown(dropping);
	}
}

registerExternalTableType("postgresql", { create: (given) => new PostgresTable(given) });
