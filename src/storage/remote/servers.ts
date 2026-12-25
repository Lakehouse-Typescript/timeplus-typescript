import { Block, type Header } from "../../common/block.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import type { Settings } from "../../common/settings.ts";
import {
	type RemoteAddress,
	type RemoteDatabase,
	type RemoteInsert,
	type RemoteQueryOptions,
	requireRemote,
} from "../../dictionaries/sources/remote.ts";
import { ActionsDag, CompiledActions } from "../../interpreter/actions.ts";
import { castFunction } from "../../interpreter/cast.ts";
import { QueryContext, Session } from "../../interpreter/context.ts";
import { executeQuery } from "../../interpreter/execute.ts";
import type { Chunk } from "../../processors/chunk.ts";
import { types } from "../../types/index.ts";
import { matchColumns } from "./match-columns.ts";

export interface RemoteShard {
	readonly addresses: readonly RemoteAddress[];
}

const isLoopback = (host: string): boolean => host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);

/** Settings for a part of a query. Limits for the result are for the whole of it. */
function settingsForPart(settings: Settings): Settings {
	const own = settings.clone();
	own.set("query_mode", "table");
	for (const name of ["max_result_rows", "max_result_bytes", "limit", "offset"]) own.set(name, "0");
	return own;
}

/** Runs queries on servers, one of which can be this one. */
export class RemoteServers {
	readonly shards: readonly RemoteShard[];
	readonly #isSecure: boolean;

	constructor(shards: readonly RemoteShard[], isSecure: boolean) {
		this.shards = shards;
		this.#isSecure = isSecure;
	}

	/** The address of a shard that is this server. Without a server around the engine all ports of the machine mean the engine itself. */
	#ownAddress({ addresses }: RemoteShard, { engine }: QueryContext): RemoteAddress | undefined {
		const own = engine.services.server?.tcpPort;
		if (this.#isSecure && own !== undefined) return undefined;
		return addresses.find(({ host, port }) => isLoopback(host) && (port === own || (own === undefined && !engine.remotes)));
	}

	#database({ addresses }: RemoteShard, context: QueryContext): RemoteDatabase {
		const settings = settingsForPart(context.settings);
		return { kind: "timeplus", addresses, database: "", isSecure: this.#isSecure, quotaKey: "", settings };
	}

	/** A context for a query of the user of an address. It ends with the query that it is for. */
	async #contextAs({ user, password }: RemoteAddress, context: QueryContext, options: RemoteQueryOptions = {}): Promise<QueryContext> {
		const { engine } = context;
		const session = (await engine.logIn?.(user, password)) ?? new Session(engine, user, { interface: "background" });
		const inner = new QueryContext(session, {
			settings: settingsForPart(context.settings),
			...(options.stage && { stage: options.stage }),
		});
		const { shard } = options;
		inner.origin = { initialQueryId: context.queryId, ...(shard && { shardNumber: shard.number, shardCount: shard.count }) };
		const end = (reason: unknown): void => {
			if (reason !== undefined && !inner.cancelled) inner.abort.abort(reason);
		};
		context.onEnd(end);
		options.signal?.addEventListener("abort", () => end(options.signal!.reason));
		return inner;
	}

	/** Runs a query on one shard. The columns become those of the header. */
	async *query(
		shard: RemoteShard,
		query: string,
		context: QueryContext,
		header?: Header,
		options: RemoteQueryOptions = {},
	): AsyncGenerator<Block, void> {
		const own = this.#ownAddress(shard, context);
		if (own) yield* this.#queryHere(own, query, context, header, options);
		else {
			const database = this.#database(shard, context);
			const initial = { user: context.currentUser, queryId: context.queryId };
			yield* requireRemote(context.engine.remotes, database).query(database, query, header, { ...options, initial });
		}
	}

	async *#queryHere(
		address: RemoteAddress,
		query: string,
		context: QueryContext,
		header: Header | undefined,
		options: RemoteQueryOptions,
	): AsyncGenerator<Block, void> {
		const { rows, header: given } = await received(address, async () =>
			executeQuery(query, await this.#contextAs(address, context, options)),
		);
		if (!rows) return;
		const positions = header ? matchColumns(given, header) : given.map((_, i) => i);
		const source = positions.map((position) => given[position]!);
		const wanted = (header ?? given).map(({ name, type }) => ({ name, type }));
		const convert = new CompiledActions(ActionsDag.converting(context, source, wanted, "position", castFunction(), types.string), source);
		const blockOf = ({ columns, rows: count }: Chunk): Block => {
			const converted = convert.run(
				positions.map((position) => columns[position]!),
				count,
			).columns;
			return new Block(
				wanted.map(({ name, type }, i) => ({ name, type, column: converted[i]!.full() })),
				count,
			);
		};
		try {
			const chunks = rows[Symbol.asyncIterator]();
			for (;;) {
				const { value, done } = await received(address, () => chunks.next());
				if (done) break;
				if (value.rows > 0) yield blockOf(value);
			}
			const [totals, extremes] = [rows.totals(), rows.extremes()];
			if (totals) options.onTotals?.(blockOf(totals));
			if (extremes) options.onExtremes?.(blockOf(extremes));
		} finally {
			rows.close();
		}
	}

	/** Runs an `INSERT` on one shard, and takes its rows. */
	async insert(shard: RemoteShard, query: string, context: QueryContext): Promise<RemoteInsert> {
		const address = this.#ownAddress(shard, context);
		if (address) {
			const { insert } = await received(address, async () => executeQuery(query, await this.#contextAs(address, context)));
			if (!insert) throw new DbError("LOGICAL_ERROR", "INSERT does not wait for its rows");
			return {
				header: insert.header,
				write: (block) => received(address, () => insert.write(block)),
				finish: () => received(address, () => insert.finish()),
				abort: (error) => insert.abort(error),
			};
		}
		const database = this.#database(shard, context);
		const remotes = requireRemote(context.engine.remotes, database);
		if (!remotes.insert) throw new DbError("NOT_IMPLEMENTED", "Rows cannot be sent to other servers here");
		return remotes.insert(database, query);
	}
}

/** Errors say which server they come from. */
async function received<Result>({ host, port }: RemoteAddress, work: () => Promise<Result>): Promise<Result> {
	try {
		return await work();
	} catch (error) {
		const { code, message } = toDbError(error);
		throw new DbError(code, `Received from ${host}:${port}. DB::Exception: ${message}`);
	}
}
