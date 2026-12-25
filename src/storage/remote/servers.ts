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
import { concatBlocks } from "../mergetree/blocks.ts";
import { RowsTable } from "../rows-table.ts";
import { isOwnAddress } from "./addresses.ts";
import { matchColumns } from "./match-columns.ts";

export interface RemoteShard {
	readonly addresses: readonly RemoteAddress[];
	/** Which of the shards of the stream there it is, counted from 1. Without it the shards have the numbers of their places here. */
	readonly part?: { readonly number: number; readonly count: number };
}

/** Settings for another server; undefined takes the default. */
type Changes = Readonly<Record<string, string | undefined>>;

/** Settings for a part of a query. Limits for the result are for the whole of it. */
function settingsForPart(settings: Settings, changes: Changes = {}): Settings {
	const own = settings.clone();
	own.set("query_mode", "table");
	for (const [name, value] of Object.entries(changes)) {
		if (value === undefined) own.reset(name);
		else own.set(name, value);
	}
	for (const name of ["max_result_rows", "max_result_bytes", "limit", "offset"]) own.reset(name);
	return own;
}

/** What a server that reads a part of a query has to know of settings that are for the server that runs the whole of it. */
function changesForReading(settings: Settings): Changes {
	const changes: Record<string, string | undefined> = { max_concurrent_queries_for_user: undefined, max_memory_usage_for_user: undefined };
	for (const name of ["optimize_skip_unused_shards", "force_optimize_skip_unused_shards"]) {
		const depth = settings.number(`${name}_nesting`);
		if (depth === 1 && settings.number(name) > 0) changes[name] = undefined;
		else if (depth > 1 && settings.number(name) > 0) changes[`${name}_nesting`] = String(depth - 1);
	}
	if (settings.number("max_execution_time_leaf") > 0) {
		changes.max_execution_time = settings.string("max_execution_time_leaf");
		changes.timeout_overflow_mode = settings.string("timeout_overflow_mode_leaf");
	}
	return changes;
}

/** How many servers have passed a query on. */
const depthOf = ({ origin }: QueryContext): number => origin?.distributedDepth ?? 0;

/** Throws if a query was passed on too often, as happens when servers ask each other in a circle. */
export function checkDepth(context: QueryContext): void {
	const most = context.settings.number("max_distributed_depth");
	if (most > 0 && depthOf(context) > most) throw new DbError("TOO_LARGE_DISTRIBUTED_DEPTH", "Maximum distributed depth exceeded");
}

const initialOf = (context: QueryContext): RemoteQueryOptions["initial"] => ({
	user: context.currentUser,
	queryId: context.queryId,
	depth: depthOf(context) + 1,
});

const sizeOf = ({ columns }: Block): number => columns.reduce((total, { column }) => total + column.byteSize(), 0);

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

	#database({ addresses }: RemoteShard, context: QueryContext, changes?: Changes): RemoteDatabase {
		const settings = settingsForPart(context.settings, changes);
		return { kind: "timeplus", addresses, database: "", isSecure: this.#isSecure, quotaKey: "", settings };
	}

	/** A context for a query of the user of an address. It ends with the query that it is for. */
	async #contextAs(
		{ user, password }: RemoteAddress,
		context: QueryContext,
		options: RemoteQueryOptions = {},
		changes?: Changes,
	): Promise<QueryContext> {
		const { engine } = context;
		const session = (await engine.logIn?.(user, password)) ?? new Session(engine, user, { interface: "background" });
		const inner = new QueryContext(session, {
			settings: settingsForPart(context.settings, changes),
			...(options.stage && { stage: options.stage }),
		});
		const { shard } = options;
		inner.origin = {
			initialQueryId: context.queryId,
			distributedDepth: depthOf(context) + 1,
			...(shard && { shardNumber: shard.number, shardCount: shard.count }),
		};
		for (const { name, blocks } of options.tables ?? []) {
			const rows = concatBlocks(blocks);
			inner.session.temporaryTables.set(name, RowsTable.of({ database: "", name }, rows, "Memory"));
		}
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
		const changes = options.shard && changesForReading(context.settings);
		if (own) yield* this.#queryHere(own, query, context, header, options, changes);
		else {
			const database = this.#database(shard, context, changes);
			yield* requireRemote(context.engine.remotes, database).query(database, query, header, { ...options, initial: initialOf(context) });
		}
	}

	async *#queryHere(
		address: RemoteAddress,
		query: string,
		context: QueryContext,
		header: Header | undefined,
		options: RemoteQueryOptions,
		changes?: Changes,
	): AsyncGenerator<Block, void> {
		const inner = received(address, () => this.#contextAs(address, context, options, changes));
		for await (const [block] of this.#runHere(address, query, await inner, header, options)) {
			if (block.rows === 0) continue;
			await options.throttle?.(sizeOf(block));
			yield block;
		}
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
	async insert(shard: RemoteShard, query: string, context: QueryContext, options: RemoteQueryOptions = {}): Promise<RemoteInsert> {
		const address = this.#ownAddress(shard, context);
		if (address) {
			const { insert } = await received(address, async () => executeQuery(query, await this.#contextAs(address, context)));
			if (!insert) throw new DbError("LOGICAL_ERROR", "INSERT does not wait for its rows");
			return {
				header: insert.header,
				async write(block) {
					await received(address, () => insert.write(block));
					await options.throttle?.(sizeOf(block));
				},
				finish: () => received(address, () => insert.finish()),
				abort: (error) => insert.abort(error),
			};
		}
		const database = this.#database(shard, context);
		const remotes = requireRemote(context.engine.remotes, database);
		if (!remotes.insert) throw new DbError("NOT_IMPLEMENTED", "Rows cannot be sent to other servers here");
		return remotes.insert(database, query, { ...options, initial: initialOf(context) });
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
