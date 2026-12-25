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
import { Chunk, type ChunkContext } from "../../processors/chunk.ts";
import { types } from "../../types/index.ts";
import { isOwnAddress } from "./addresses.ts";
import { matchColumns } from "./match-columns.ts";

export interface RemoteShard {
	readonly addresses: readonly RemoteAddress[];
	/** Which of the shards of the stream there it is, counted from 1. Without it the shards have the numbers of their places here. */
	readonly part?: { readonly number: number; readonly count: number };
}

/** Settings for a part of a query. Limits for the result are for the whole of it. */
function settingsForPart(settings: Settings, changes: Readonly<Record<string, string>> = {}): Settings {
	const own = settings.clone();
	own.set("query_mode", "table");
	for (const [name, value] of Object.entries(changes)) own.set(name, value);
	for (const name of ["max_result_rows", "max_result_bytes", "limit", "offset"]) own.set(name, "0");
	return own;
}

const initialOf = ({ currentUser, queryId }: QueryContext): RemoteQueryOptions["initial"] => ({ user: currentUser, queryId });

export const chunkOf = ({ columns, rows }: Block, context?: ChunkContext): Chunk =>
	new Chunk(
		columns.map(({ column }) => column),
		rows,
		context,
	);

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
		return addresses.find((address) => isOwnAddress(address, this.#isSecure, engine));
	}

	#database({ addresses }: RemoteShard, context: QueryContext, changes?: Readonly<Record<string, string>>): RemoteDatabase {
		const settings = settingsForPart(context.settings, changes);
		return { kind: "timeplus", addresses, database: "", isSecure: this.#isSecure, quotaKey: "", settings };
	}

	/** A context for a query of the user of an address. It ends with the query that it is for. */
	async #contextAs(
		{ user, password }: RemoteAddress,
		context: QueryContext,
		options: RemoteQueryOptions = {},
		changes?: Readonly<Record<string, string>>,
	): Promise<QueryContext> {
		const { engine } = context;
		const session = (await engine.logIn?.(user, password)) ?? new Session(engine, user, { interface: "background" });
		const inner = new QueryContext(session, {
			settings: settingsForPart(context.settings, changes),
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
			yield* requireRemote(context.engine.remotes, database).query(database, query, header, { ...options, initial: initialOf(context) });
		}
	}

	async *#queryHere(
		address: RemoteAddress,
		query: string,
		context: QueryContext,
		header: Header | undefined,
		options: RemoteQueryOptions,
	): AsyncGenerator<Block, void> {
		const inner = received(address, () => this.#contextAs(address, context, options));
		for await (const [block] of this.#runHere(address, query, await inner, header, options)) if (block.rows > 0) yield block;
	}

	/** Reads from one shard without an end. The setting `seek_to` says where that begins. */
	async *follow(
		shard: RemoteShard,
		query: string,
		context: QueryContext,
		header: Header,
		{ seekTo, ...options }: RemoteQueryOptions & { readonly seekTo: string },
	): AsyncGenerator<Chunk, void> {
		const changes = { query_mode: "streaming", exec_mode: "normal", seek_to: seekTo, remote_fetch: "1" };
		const own = this.#ownAddress(shard, context);
		if (own) {
			const inner = await received(own, () => this.#contextAs(own, context, options, changes));
			for await (const [block, marks] of this.#runHere(own, query, inner, header, options)) {
				if (block.rows > 0 || marks?.sequence !== undefined) yield chunkOf(block, marks);
			}
			return;
		}
		const database = this.#database(shard, context, changes);
		const remotes = requireRemote(context.engine.remotes, database);
		if (!remotes.follow) throw new DbError("NOT_IMPLEMENTED", "Streams of other servers cannot be read here");
		yield* remotes.follow(database, query, header, { ...options, initial: initialOf(context) });
	}

	/** All chunks of a query as blocks with the columns of the header. */
	async *#runHere(
		address: RemoteAddress,
		query: string,
		context: QueryContext,
		header: Header | undefined,
		options: RemoteQueryOptions,
	): AsyncGenerator<[block: Block, marks: ChunkContext | undefined], void> {
		const { rows, header: given } = await received(address, () => executeQuery(query, context));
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
				yield [blockOf(value), value.context];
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
		throw new DbError(code, `Received from ${host}:${port}. DB::Exception: ${message}.`);
	}
}
