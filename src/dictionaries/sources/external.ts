import { type Column, ColumnNullable, concatColumns } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import { defaultCodec } from "../../common/compression/index.ts";
import { DbError } from "../../common/errors.ts";
import { ClickHouseConnection } from "../../connectors/clickhouse/connection.ts";
import { Pool } from "../../connectors/pool.ts";
import type { Operator } from "../../processors/operator.ts";
import { formatSettingsFrom } from "../../serialization/index.ts";
import { fitted } from "../../storage/external/clickhouse/server.ts";
import { DEFAULT_POOL_SIZE, networkOf } from "../../storage/external/databases/network.ts";
import { MySqlPool, type MySqlPoolOptions, type MySqlServer } from "../../storage/external/mysql/pool.ts";
import { MySqlSource } from "../../storage/external/mysql/rows.ts";
import type { PostgresServer } from "../../storage/external/postgresql/pool.ts";
import { PostgresSource } from "../../storage/external/postgresql/rows.ts";
import { postgresPool } from "../../storage/external/postgresql/table.ts";
import { isNullable, makeNullableSafe, types } from "../../types/index.ts";
import type { DictionaryStructure } from "../structure.ts";
import type { RunQuery } from "./queries.ts";
import type { RemoteAddress } from "./remote.ts";
import { type Blocks, type SourceArguments, sourceContext, whileExecuting } from "./source.ts";

/** Databases of other makers, reached in the way that external tables do it. */

/** A way to ask a database. */
export interface DatabaseLink {
	readonly run: RunQuery;
	close?(): void;
}

/** Queries of MySQL and PostgreSQL give text. That is enough to see that something has changed. */
const textHeader: Header = [{ name: "Sample Block", type: types.string }];

/** Puts a value where there is null. */
function withoutNulls(column: Column, value: Column): Column {
	if (!(column instanceof ColumnNullable)) return column;
	const { nested, nulls } = column;
	if (!column.hasNulls()) return nested;
	return concatColumns([nested, value]).gather(Int32Array.from(nulls, (isNull, row) => (isNull ? nulls.length : row)));
}

/** Runs a query. `makeSource` gets the header, in which all types that can be null are so. Null becomes the default of the attribute. */
async function* rowsOf(header: Header, { attributes }: DictionaryStructure, makeSource: (header: Header) => Operator): Blocks {
	const values = header.map(({ name, type }) => {
		if (isNullable(type)) return undefined;
		return attributes.find((attribute) => attribute.name === name)?.nullValue ?? type.defaults(1);
	});
	const source = makeSource(header.map(({ name, type }) => ({ name, type: makeNullableSafe(type) })));
	try {
		for (let chunk = await source.next(); chunk; chunk = await source.next()) {
			const { columns, rows } = chunk;
			if (rows === 0) continue;
			const filled = columns.map((column, i) => (values[i] ? withoutNulls(column.full(), values[i]) : column.full()));
			yield new Block(
				header.map(({ name, type }, i) => ({ name, type, column: filled[i]! })),
				rows,
			);
		}
	} finally {
		source.close();
	}
}

export interface MySqlLinkOptions extends MySqlPoolOptions {
	/** Ends each connection after its query. */
	readonly closes: boolean;
	/** How many times a query is sent again because a connection was lost. */
	readonly retries: number;
}

export function linkMySql(servers: readonly MySqlServer[], options: MySqlLinkOptions, args: SourceArguments): DatabaseLink {
	const { engine, structure } = args;
	const { settings, timeZone } = engine;
	const log = (text: string): void => engine.log("warning", "MySQLDictionarySource", text);
	const pool = new MySqlPool(networkOf(sourceContext(args), "MySQL"), servers, options, log);
	const { closes, retries } = options;
	const maxRows = settings.number("external_storage_max_read_rows") || settings.number("max_block_size");
	const maxBytes = settings.number("external_storage_max_read_bytes");
	return {
		run: (query, header = textHeader) =>
			whileExecuting(
				"MySQL",
				rowsOf(header, structure, (asked) => new MySqlSource(pool, { header: asked, query, timeZone, maxRows, maxBytes, closes, retries })),
			),
		close: () => pool.close(),
	};
}

export function linkPostgres(servers: readonly PostgresServer[], args: SourceArguments): DatabaseLink {
	const { engine, structure } = args;
	const { settings } = engine;
	const pool = postgresPool(sourceContext(args), servers, settings.number("postgresql_connection_pool_size"));
	return {
		async run(query, header = textHeader) {
			let lease: ReturnType<typeof pool.take> | undefined = Promise.resolve(await pool.take());
			const take = (): ReturnType<typeof pool.take> => {
				const taken = lease ?? pool.take();
				lease = undefined;
				return taken;
			};
			const options = { query: query.replace(/;$/, ""), maxRows: header === textHeader ? 1 : 8192 };
			return whileExecuting(
				"PostgreSQL",
				rowsOf(header, structure, (asked) => new PostgresSource({ take }, { ...options, header: asked })),
			);
		},
		close: () => pool.close(),
	};
}

/** The settings of the dictionary count only here. */
export function linkClickHouse(
	{ host, port, user, password }: RemoteAddress,
	database: string,
	isSecure: boolean,
	args: SourceArguments,
): DatabaseLink {
	const context = sourceContext(args);
	const { settings } = context;
	const network = networkOf(context, "ClickHouse");
	const options = {
		...{ host, port, user, password, database },
		codec: defaultCodec,
		tls: isSecure ? (network.usualTls?.(host) ?? { verifies: true }) : undefined,
		settings: formatSettingsFrom(settings),
		connectTimeout: settings.number("connect_timeout") * 1000,
		timeout: settings.number("receive_timeout") * 1000,
	};
	const pool = new Pool(DEFAULT_POOL_SIZE, () => ClickHouseConnection.open(network, options));
	return {
		async run(query, header) {
			const lease = await pool.take(settings.number("connection_pool_max_wait_ms"));
			if (!lease) throw new DbError("NO_FREE_CONNECTION", "No free connection to ClickHouse for dictionary query");
			const read = async function* (): Blocks {
				let isOver = false;
				try {
					for await (const block of lease.connection.query(query)) {
						if (block.rows > 0) yield header ? fitted(block, header, context) : block;
					}
					isOver = true;
				} finally {
					if (isOver) lease.release();
					else lease.connection.cancel().then(lease.drop, lease.drop);
				}
			};
			return whileExecuting("ClickHouseSource", read());
		},
		close: () => pool.close(),
	};
}
