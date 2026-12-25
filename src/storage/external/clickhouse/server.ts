import { Block, type Header } from "../../../common/block.ts";
import { defaultCodec } from "../../../common/compression/index.ts";
import { DbError } from "../../../common/errors.ts";
import { ClickHouseConnection, type ClickHouseOptions } from "../../../connectors/clickhouse/connection.ts";
import type { Host, TlsOptions } from "../../../connectors/host.ts";
import { type Lease, Pool } from "../../../connectors/pool.ts";
import { castColumn } from "../../../interpreter/cast.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { backQuoteIfNeeded } from "../../../parser/index.ts";
import { formatSettingsFrom } from "../../../serialization/index.ts";
import { matchColumns } from "../../remote/match-columns.ts";
import { networkOf } from "../databases/network.ts";
import type { ExternalSettings } from "../settings.ts";

/** A server of ClickHouse as the settings of an external table describe it. */

const verifyModes: ReadonlySet<string> = new Set(["none", "relaxed", "strict", "once"]);
const isOwnMachine = (host: string): boolean => host === "localhost" || host === "::1" || host.startsWith("127.");

const files = [
	["ca", "ssl_ca_cert_file", "CA certificate"],
	["certificate", "ssl_cert_file", "certificate"],
	["key", "ssl_key_file", "private key"],
] as const;

function tlsOptions(settings: ExternalSettings, host: Host, name: string): TlsOptions | undefined {
	if (!settings.bool("secure")) return undefined;
	const mode = settings.string("ssl_verify_mode");
	if (!verifyModes.has(mode)) {
		throw new DbError("BAD_ARGUMENTS", `Invalid ssl_verify_mode '${mode}'. Valid values: none, relaxed, strict, once`);
	}
	const texts: Partial<Record<(typeof files)[number][0], string>> = {};
	for (const [part, setting, what] of files) {
		const path = settings.string(setting);
		if (path === "") continue;
		const full = host.fullPath(path);
		if (!host.files.exists(full)) throw new DbError("BAD_ARGUMENTS", `SSL ${what} file '${path}' does not exist`);
		texts[part] = new TextDecoder().decode(host.files.read(full));
	}
	return { ...texts, verifies: mode !== "none", checksName: mode === "strict" || !isOwnMachine(name) };
}

/** `host:port` */
function readAddress(text: string): { host: string; port: number } {
	const colon = text.indexOf(":");
	if (colon < 0) throw new DbError("BAD_ARGUMENTS", "Invalid ClickHouse address, expected format '<host>:<port>'");
	const port = Number.parseInt(text.slice(colon + 1), 10);
	if (!(port > 0 && port < 65_536)) throw new DbError("BAD_ARGUMENTS", "Invalid port in ClickHouse address");
	return { host: text.slice(0, colon), port };
}

const mostConnections = 3000;

export class ClickHouseServer {
	readonly #pool: Pool<ClickHouseConnection>;

	constructor(settings: ExternalSettings, context: QueryContext) {
		const { settings: defaults } = context;
		const address = readAddress(settings.string("address"));
		const host = networkOf(context, "ClickHouse");
		const options: ClickHouseOptions = {
			...address,
			user: settings.string("user"),
			password: settings.string("password"),
			database: settings.string("database"),
			codec: settings.bool("compression") ? defaultCodec : undefined,
			tls: tlsOptions(settings, host, address.host),
			settings: formatSettingsFrom(defaults),
			connectTimeout: defaults.number("connect_timeout") * 1000,
			timeout: defaults.number("receive_timeout") * 1000,
		};
		const size = settings.isChanged("pooled_connections") ? settings.number("pooled_connections") : mostConnections;
		this.#pool = new Pool(size, () => ClickHouseConnection.open(host, options));
	}

	/** Throws if the server does not answer. */
	async check(patience: number): Promise<void> {
		(await this.#pool.take(patience))?.release();
	}

	/** A connection for a query. Throws if all are in use for long. */
	async take(patience: number): Promise<Lease<ClickHouseConnection>> {
		const lease = await this.#pool.take(patience);
		if (lease) return lease;
		const advice = "please try stop some running queries or use a bigger value for pooled_connections setting";
		throw new DbError("NO_FREE_CONNECTION", `No connection available, ${advice}`);
	}

	/** Gives all rows of a query. */
	async rowsOf(text: string, patience: number): Promise<Block[]> {
		const lease = await this.take(patience);
		try {
			const blocks: Block[] = [];
			for await (const block of lease.connection.query(text)) if (block.rows > 0) blocks.push(block);
			return blocks;
		} finally {
			lease.release();
		}
	}

	close(): void {
		this.#pool.close();
	}
}

/** The name of a table there. */
export const placeOf = (database: string, table: string): string =>
	`${database && `${backQuoteIfNeeded(database)}.`}${backQuoteIfNeeded(table)}`;

/** Gives a block the columns and types that a query here counts on. */
export function fitted(block: Block, header: Header, context: QueryContext): Block {
	const positions = matchColumns(block.columns, header);
	return new Block(
		header.map(({ name, type }, i) => {
			const { column, type: from } = block.columns[positions[i]!]!;
			return { name, type, column: from.equals(type) ? column : castColumn(column, from, type, context).full() };
		}),
		block.rows,
	);
}
