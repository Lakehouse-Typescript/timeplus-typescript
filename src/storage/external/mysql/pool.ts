import { DbError, SystemError } from "../../../common/errors.ts";
import type { Host } from "../../../connectors/host.ts";
import { MySqlConnection, MySqlError } from "../../../connectors/mysql/connection.ts";
import { type Lease, Pool, type Replica, takeFrom } from "../../../connectors/pool.ts";

export interface MySqlServer {
	readonly host: string;
	readonly port: number;
	readonly user: string;
	readonly password: string;
	readonly database: string;
	readonly priority: number;
	/** Path of the socket of a server on this machine. */
	readonly socket?: string;
	/** Times that count for this server instead of those of all. */
	readonly connectTimeout?: number;
	readonly timeout?: number;
}

export interface MySqlPoolOptions {
	/** How many connections to each server there can be. */
	readonly size: number;
	/** Milliseconds. */
	readonly connectTimeout: number;
	/** Milliseconds that a server may be silent. */
	readonly timeout: number;
	/** Milliseconds to wait for a connection that others use. */
	readonly patience?: number;
	readonly tries?: number;
}

interface Place extends Replica<MySqlConnection> {
	readonly label: string;
	readonly port: number;
}

const isFull = "mysqlxx::Pool is full";

/** Tells what a server or the connection to it has said, in the words of Proton. */
export function mySqlFailure(error: unknown, connection: MySqlConnection, query?: string): unknown {
	if (!(error instanceof MySqlError)) return error;
	const { host, port } = connection.options;
	const kind = error.isLost ? "ConnectionLost" : "BadQuery";
	const during = query === undefined || error.isLost ? "" : ` while executing query: '${query}'`;
	return new SystemError(error.code, `mysqlxx::${kind}: ${error.message}${during} (${host}:${port})`, { cause: error });
}

/** Connections to MySQL or MariaDB, where several servers can stand for the same database. */
export class MySqlPool {
	readonly #servers: Place[];
	readonly #options: MySqlPoolOptions;
	readonly #log: (message: string) => void;

	constructor(host: Host, servers: readonly MySqlServer[], options: MySqlPoolOptions, log: (message: string) => void) {
		if (options.size === 0) throw new DbError("BAD_ARGUMENTS", "Connection pool cannot have zero size");
		const { size, connectTimeout, timeout } = options;
		this.#options = options;
		this.#log = log;
		this.#servers = servers.map(({ priority, ...server }) => ({
			priority,
			port: server.port,
			label: `${server.database}@${server.host}:${server.port} as user ${server.user}`,
			pool: new Pool(size, () => MySqlConnection.open(host, { connectTimeout, timeout, ...server })),
		}));
	}

	async take(): Promise<Lease<MySqlConnection>> {
		const { tries = 3, patience = 5000 } = this.#options;
		const labels = this.#servers.map(({ label }) => label);
		const problems = new Map<string, string>();
		let full: Place | undefined;
		const lease = await takeFrom<MySqlConnection, Place>(this.#servers, {
			tries,
			patience: 0,
			failed: (server, _attempt, error) => {
				if (error !== undefined && !(error instanceof MySqlError)) throw error;
				full = error ? undefined : server;
				const code = error?.code ?? 0;
				// Proton only knows the port when there was a connection.
				const port = error?.isConnected ? server.port : 0;
				const reason = error ? `mysqlxx::ConnectionFailed: ${error.message} ((nullptr):${port})` : isFull;
				problems.set(server.label, `ERROR ${code} : ${reason}`);
				this.#log(`Connection to ${server.label} failed: ${reason}`);
			},
		});
		if (lease) return lease;
		if (full) {
			const late = await full.pool.take(patience);
			if (late) return late;
			throw new SystemError(0, `${isFull} (connection_wait_timeout is exceeded)`);
		}
		const list = labels.map((label) => (problems.has(label) ? `${label}, ${problems.get(label)}` : "")).join(", ");
		const which = new Set(this.#servers.map(({ priority }) => priority)).size > 1 ? "all mysql replicas" : "mysql";
		throw new DbError("ALL_CONNECTION_TRIES_FAILED", `Connections to ${which} failed: ${list}`);
	}

	close(): void {
		for (const { pool } of this.#servers) pool.close();
	}
}
