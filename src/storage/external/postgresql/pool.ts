import { DbError, ForeignError } from "../../../common/errors.ts";
import type { Host } from "../../../connectors/host.ts";
import { type Lease, Pool, type Replica, takeFrom } from "../../../connectors/pool.ts";
import { PostgresConnection } from "../../../connectors/postgresql/connection.ts";
import { PostgresError } from "../../../connectors/postgresql/errors.ts";

export interface PostgresServer {
	readonly host: string;
	readonly port: number;
	readonly user: string;
	readonly password: string;
	readonly database: string;
	readonly priority: number;
}

export interface PostgresPoolOptions {
	/** How many connections to each server there can be. */
	readonly size: number;
	/** Milliseconds to wait for a connection that others use. */
	readonly patience: number;
	readonly tries: number;
	/** Closes connections after each use. */
	readonly closes: boolean;
	/** Milliseconds. */
	readonly connectTimeout: number;
}

interface Place extends Replica<PostgresConnection> {
	readonly label: string;
}

/** Names of errors in the client library that Proton uses, by the number of the error or the first two characters of it. */
const names: Readonly<Record<string, string>> = {
	"0A": "feature_not_supported",
	"22": "data_exception",
	"23": "integrity_constraint_violation",
	"23001": "restrict_violation",
	"23502": "not_null_violation",
	"23503": "foreign_key_violation",
	"23505": "unique_violation",
	"23514": "check_violation",
	"24": "invalid_cursor_state",
	"26": "invalid_sql_statement_name",
	"34": "invalid_cursor_name",
	"40": "transaction_rollback",
	"40001": "serialization_failure",
	"40P01": "deadlock_detected",
	"42501": "insufficient_privilege",
	"42601": "syntax_error",
	"42703": "undefined_column",
	"42883": "undefined_function",
	"42P01": "undefined_table",
	"53": "insufficient_resources",
	"53100": "disk_full",
	"53200": "out_of_memory",
	"53300": "too_many_connections",
	P0: "plpgsql_error",
	P0001: "plpgsql_raise",
	P0002: "plpgsql_no_data_found",
	P0003: "plpgsql_too_many_rows",
};

/** What PostgreSQL has said, as an error of a query here. */
export class PostgresFailure extends ForeignError {
	readonly state: string;
	readonly #kind: string;

	constructor(error: PostgresError, during = "") {
		super("STD_EXCEPTION", `${during}${error.message}`, { cause: error });
		this.state = error.state;
		this.#kind = error.isLost ? "broken_connection" : (names[error.state] ?? names[error.state.slice(0, 2)] ?? "sql_error");
	}

	override display(): string {
		return `std::exception. Code: 1001, type: pqxx::${this.#kind}, e.what() = ${this.message}`;
	}
}

export const postgresFailure = (error: unknown, during?: string): unknown =>
	error instanceof PostgresError ? new PostgresFailure(error, during) : error;

/** Connections to PostgreSQL, where several servers can stand for the same database. */
export class PostgresPool {
	readonly #servers: Place[];
	readonly #options: PostgresPoolOptions;
	readonly #log: (message: string) => void;

	constructor(host: Host, servers: readonly PostgresServer[], options: PostgresPoolOptions, log: (message: string) => void) {
		const { size, connectTimeout } = options;
		this.#options = options;
		this.#log = log;
		this.#servers = servers.map(({ priority, ...server }) => ({
			priority,
			label: `${server.host}:${server.port}`,
			pool: new Pool(size, () => PostgresConnection.open(host, { ...server, connectTimeout })),
		}));
	}

	async take(): Promise<Lease<PostgresConnection>> {
		const { tries, patience, closes } = this.#options;
		let problem = "";
		const lease = await takeFrom<PostgresConnection, Place>(this.#servers, {
			tries,
			patience,
			failed: ({ label }, attempt, error) => {
				if (error === undefined) this.#log("Unable to fetch connection within the timeout");
				else if (error instanceof PostgresError) {
					problem = `Try ${attempt}. Connection to \`${label}\` failed with error: ${error.message}\n`;
					this.#log(`Connection error: ${error.message}`);
				} else throw error;
			},
		});
		if (!lease) throw new DbError("POSTGRESQL_CONNECTION_FAILURE", problem);
		return closes ? { ...lease, release: lease.drop } : lease;
	}

	/** Does something with a connection. */
	async use<Result>(work: (connection: PostgresConnection) => Promise<Result>): Promise<Result> {
		const lease = await this.take();
		try {
			return await work(lease.connection);
		} catch (error) {
			throw postgresFailure(error);
		} finally {
			lease.release();
		}
	}

	close(): void {
		for (const { pool } of this.#servers) pool.close();
	}
}
