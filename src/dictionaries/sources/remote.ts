import type { Block, Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { Settings } from "../../common/settings.ts";

export type RemoteKind = "timeplus" | "clickhouse" | "mysql" | "postgresql";

/** One of several copies of a database. */
export interface RemoteAddress {
	readonly host: string;
	readonly port: number;
	readonly user: string;
	readonly password: string;
	/** Those with the least number are tried first. */
	readonly priority: number;
}

export interface RemoteDatabase {
	readonly kind: RemoteKind;
	readonly addresses: readonly RemoteAddress[];
	readonly database: string;
	readonly isSecure: boolean;
	readonly quotaKey: string;
	readonly settings: Settings;
}

/** Asks other databases. */
export interface RemoteDatabases {
	/** Runs a query there. The rows come in the columns of the header, or in those of the result if there is none. */
	query(database: RemoteDatabase, query: string, header?: Header): AsyncIterable<Block>;
}

/** Throws if queries must not ask other databases. */
export function requireRemote(remotes: RemoteDatabases | undefined, { kind, addresses }: RemoteDatabase): RemoteDatabases {
	if (remotes) return remotes;
	const { host = "", port = 0 } = addresses[0] ?? {};
	const reason = `There is no connection to other databases here, so that \`${kind}\` at ${host}:${port} cannot be asked`;
	throw new DbError("SUPPORT_IS_DISABLED", reason);
}
