import type { Block, Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { Settings } from "../../common/settings.ts";
import type { Stage } from "../../interpreter/query.ts";
import type { Chunk } from "../../processors/chunk.ts";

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

export interface RemoteQueryOptions {
	/** How far the query is computed there; to its end if it is left out. Only for servers of the kind `timeplus`. */
	readonly stage?: Stage | undefined;
	/** Which of several servers this is, counted from 1. */
	readonly shard?: { readonly number: number; readonly count: number };
	/** Ends the query when nobody wants more rows. */
	readonly signal?: AbortSignal;
	/** The query that this one is a part of, and how many servers have passed it on. */
	readonly initial?: { readonly user: string; readonly queryId: string; readonly depth: number };
	/** Rows that the query finds as tables with these names. */
	readonly tables?: readonly { readonly name: string; readonly blocks: readonly Block[] }[];
	/** Slows down the exchange of rows; called with a number of bytes. */
	readonly throttle?: ((bytes: number) => Promise<void>) | undefined;
	/** Gets the row of `WITH TOTALS`. */
	onTotals?(block: Block): void;
	/** Gets the rows with the least and the greatest values. */
	onExtremes?(block: Block): void;
}

/** An `INSERT` that waits for its rows. */
export interface RemoteInsert {
	/** Columns that blocks must have. */
	readonly header: Header;
	write(block: Block): Promise<void>;
	finish(): Promise<void>;
	/** Called instead of {@link finish} if there will be no more rows. */
	abort(error: unknown): void;
}

/** Asks other databases. */
export interface RemoteDatabases {
	/** Runs a query there. The rows come in the columns of the header, or in those of the result if there is none. */
	query(database: RemoteDatabase, query: string, header?: Header, options?: RemoteQueryOptions): AsyncIterable<Block>;
	/** Runs a query that does not end. Chunks without rows tell how far the server is. */
	follow?(database: RemoteDatabase, query: string, header: Header, options?: RemoteQueryOptions): AsyncIterable<Chunk>;
	/** Starts `INSERT … FORMAT Native` there. */
	insert?(database: RemoteDatabase, query: string, options?: RemoteQueryOptions): Promise<RemoteInsert>;
}

/** Throws if queries must not ask other databases. */
export function requireRemote(remotes: RemoteDatabases | undefined, { kind, addresses }: RemoteDatabase): RemoteDatabases {
	if (remotes) return remotes;
	const { host = "", port = 0 } = addresses[0] ?? {};
	const reason = `There is no connection to other databases here, so that \`${kind}\` at ${host}:${port} cannot be asked`;
	throw new DbError("SUPPORT_IS_DISABLED", reason);
}
