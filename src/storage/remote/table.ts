import { isAggregateFunctionName } from "../../aggregates/factory.ts";
import type { Block, Header, NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { NetError } from "../../common/remote-errors.ts";
import type { RemoteInsert } from "../../dictionaries/sources/remote.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { defaultOptions, isAfter, type Stage } from "../../interpreter/query.ts";
import type { SeekPoint } from "../../interpreter/rewrite/seek.ts";
import { SelectInterpreter } from "../../interpreter/select.ts";
import { call, identifier, replaceDeep, replaceInSelect } from "../../interpreter/tree.ts";
import type { Expression, FunctionCall, Identifier, SelectQuery } from "../../parser/ast.ts";
import { backQuoteIfNeeded, cloneNode, formatNode, walk } from "../../parser/index.ts";
import type { Chunk } from "../../processors/chunk.ts";
import { Operator } from "../../processors/operator.ts";
import { PipelineModel } from "../../processors/pipeline-model.ts";
import { type PlanOutput, PlanStep } from "../../processors/plan.ts";
import { isInteger, types } from "../../types/index.ts";
import type { ColumnsDescription } from "../columns.ts";
import { TableDescriber } from "../describe.ts";
import { metadataOf, pickColumns } from "../rows-table.ts";
import { serversToRead } from "../stream/prune.ts";
import { pointsOfShards } from "../stream/read.ts";
import { Sharding } from "../stream/sharding.ts";
import { type ReadRequest, type Sink, Table, type TableFeatures, type TableId } from "../table.ts";
import { type FollowedShard, FollowRemoteStep } from "./follow.ts";
import { type GlobalTables, takeGlobalTables } from "./global-tables.ts";
import { insertingThrottler, readingThrottler } from "./network-limits.ts";
import { checkDepth, chunkOf, type RemoteServers } from "./servers.ts";
import { RemoteSink } from "./sink.ts";

const virtuals: readonly NameAndType[] = [
	{ name: "_table", type: types.string },
	{ name: "_part", type: types.string },
	{ name: "_part_index", type: types.uint64 },
	{ name: "_part_uuid", type: types.uuid },
	{ name: "_partition_id", type: types.string },
	{ name: "_sample_factor", type: types.float64 },
	{ name: "_part_offset", type: types.uint64 },
	{ name: "_row_exists", type: types.uint8 },
	{ name: "_shard_num", type: types.uint32 },
];

/** Whether there is such a call in a query or an expression. */
function uses(node: Expression | SelectQuery, isWanted: (call: FunctionCall) => boolean): boolean {
	let found = false;
	walk(node, (one) => {
		if (!found && one.kind === "function") found = isWanted(one as FunctionCall);
		return found ? false : undefined;
	});
	return found;
}

/** `_shard_num` as the shards know it. Its name is not that of the function, which can be in the query as well. */
const shardNumber = call("to_uint32", call("shard_num"));

const isShardNumber = ({ name }: FunctionCall): boolean => name === "shard_num" || name === "shard_count";

/** Whether a query has groups or windows, which can have rows of all shards in them. */
function needsAllRows(query: SelectQuery): boolean {
	if (query.groupBy || query.groupByAll || query.groupingSets || query.withTotals) return true;
	const isOfMany = ({ name, window }: FunctionCall): boolean => window !== undefined || isAggregateFunctionName(name);
	const order = (query.orderBy ?? []).map(({ expression }) => expression);
	return [...query.select, ...(query.having ? [query.having] : []), ...order].some((node) => uses(node, isOfMany));
}

interface LastRows {
	totals?: Chunk;
	extremes?: Chunk;
}

/** Asks all shards. The signal tells them that nobody wants more rows. */
type AskShards = (last: LastRows, signal: AbortSignal) => AsyncGenerator<Block, void>[];

/** Takes the blocks of all shards as they come. */
class RemoteSource extends Operator {
	readonly name = "Remote";
	readonly #ask: AskShards;
	readonly #last: LastRows = {};
	readonly #abort = new AbortController();
	#pending: Map<AsyncGenerator<Block, void>, Promise<() => Chunk | undefined>> | undefined;

	constructor(header: Header, ask: AskShards) {
		super(header);
		this.#ask = ask;
	}

	#wait(shard: AsyncGenerator<Block, void>): void {
		const next = shard.next().then(({ value, done }) => () => {
			if (done) this.#pending!.delete(shard);
			else this.#wait(shard);
			return done ? undefined : chunkOf(value);
		});
		next.catch(() => {});
		this.#pending!.set(shard, next);
	}

	async next(): Promise<Chunk | undefined> {
		if (!this.#pending) {
			this.#pending = new Map();
			for (const shard of this.#ask(this.#last, this.#abort.signal)) this.#wait(shard);
		}
		while (this.#pending.size > 0) {
			const take = await Promise.race(this.#pending.values());
			const chunk = take();
			if (chunk) return chunk;
		}
		return undefined;
	}

	override totals(): Chunk | undefined {
		return this.#last.totals;
	}

	override extremes(): Chunk | undefined {
		return this.#last.extremes;
	}

	override close(): void {
		this.#abort.abort();
		for (const shard of this.#pending?.keys() ?? []) void shard.return().catch(() => {});
	}
}

/** Reads what all shards give. */
class ReadFromRemoteStep extends PlanStep {
	readonly name = "ReadFromRemote";
	readonly #header: Header;
	readonly #ask: AskShards;
	readonly #shards: number;

	constructor(header: Header, ask: AskShards, shards: number) {
		super();
		this.#header = header;
		this.#ask = ask;
		this.#shards = shards;
		this.description = "Read from remote replica";
	}

	protected override computeOutput(): PlanOutput {
		return { header: this.#header, streaming: false };
	}

	build(): Operator {
		return new RemoteSource(this.#header, this.#ask);
	}

	/** Proton does not show the processors of this step. */
	override modelPipeline(): PipelineModel {
		const model = new PipelineModel(this.#header);
		model.streams = this.#shards;
		return model;
	}
}

export interface RemoteTableOptions {
	readonly servers: RemoteServers;
	/** The table on the other servers. */
	readonly target: TableId;
	/** Which shard new rows go to. */
	readonly shardingKey?: Expression | undefined;
	/** New rows may go to any shard. */
	readonly anyShard?: boolean;
}

/** A table of other servers, each of which can have a part of the rows. */
export class RemoteTable extends Table {
	readonly engine = "Distributed";
	readonly #options: RemoteTableOptions;

	constructor(id: TableId, columns: ColumnsDescription, options: RemoteTableOptions) {
		super(id, metadataOf(columns));
		this.#options = options;
	}

	override get features(): TableFeatures {
		return { final: true, sampling: true, subcolumns: true, prewhere: true, remote: true, insertBlocks: "as they come" };
	}

	override get virtuals(): readonly NameAndType[] {
		return virtuals;
	}

	/** Whether the query calls a function that only this server may know. */
	#usesOwnFunctions(query: SelectQuery, context: QueryContext): boolean {
		const { userFunctions } = context.services;
		if (!userFunctions) return false;
		return uses(query, ({ name }) => userFunctions.isAggregate(name) || userFunctions.find(name, context) !== undefined);
	}

	/** The other servers compute as much of a query as they can. Tables that are joined may be here only. */
	override stage(wanted: Stage, query: SelectQuery, context: QueryContext): Stage {
		if (query.from?.length !== 1 || this.#usesOwnFunctions(query, context)) return "fetch_columns";
		const { settings } = context;
		const noMerge = settings.number("distributed_group_by_no_merge");
		const afterAggregation = settings.bool("distributed_push_down_limit") ? "after_aggregation_and_limit" : "after_aggregation";
		if (noMerge === 2) return afterAggregation;
		if (noMerge > 0) return "complete";
		if (wanted === "with_mergeable_state") return wanted;
		if (this.#options.servers.shards.length === 1) return isAfter(wanted, "complete") ? wanted : "complete";
		// Without groups the shards can also do what comes after them.
		if (query.distinct || query.limitBy || settings.bool("extremes") || needsAllRows(query)) return "with_mergeable_state";
		if (query.orderBy || query.limit || query.offset) return afterAggregation;
		return "complete";
	}

	/** The query for the shards, and the tables that go with it. */
	#query({ query, stage, columns, final, sets, context }: ReadRequest): { readonly text: string; readonly tables?: GlobalTables } {
		const { target } = this.#options;
		const table: Identifier = { kind: "identifier", parts: [target.database, target.name] };
		if (stage === "fetch_columns" || !query) {
			const names = columns.map((name) => (name === "_shard_num" ? shardNumber : identifier(name)));
			const from: SelectQuery["from"] = [{ kind: "table", table: { kind: "table_expression", table, ...(final && { final }) } }];
			return { text: formatNode({ kind: "select", select: names.length > 0 ? names : [shardNumber], from }) };
		}
		const copy = cloneNode(query);
		// They are among the settings of the context, which the servers get.
		delete copy.settings;
		const tables = takeGlobalTables(copy, sets, context);
		const [first] = copy.from ?? [];
		if (first?.kind === "table") {
			const { func: _, ...rest } = first.table;
			first.table = { ...rest, table };
		}
		replaceInSelect(copy, (expression) =>
			replaceDeep(expression, (node) =>
				node.kind === "identifier" && node.parts.at(-1) === "_shard_num"
					? { ...cloneNode(shardNumber), alias: node.alias ?? "_shard_num" }
					: node,
			),
		);
		return { text: formatNode(copy), tables };
	}

	/** Columns of what the shards give. */
	async #headerOf({ query, stage, columns, context }: ReadRequest): Promise<Header> {
		if (stage === "fetch_columns" || !query)
			return columns.length > 0 ? pickColumns(this, columns) : [{ name: "_dummy", type: types.uint8 }];
		const interpreter = await SelectInterpreter.create(cloneNode(query), context.child(), { ...defaultOptions, stage, onlyAnalyze: true });
		const { beforeOrderBy } = interpreter.prepared.analysis;
		let header: Header = interpreter.header;
		if (stage === "with_mergeable_state" || !beforeOrderBy) header = (await interpreter.plan()).header;
		else if (stage !== "complete") header = beforeOrderBy.outputs;
		// The numbers of shards are constants only here.
		const isConstant = !uses(query, isShardNumber);
		return header.map(({ name, type, constant }) => ({ name, type, ...(isConstant && constant && { constant }) }));
	}

	/** Reads without an end. The servers only pick the columns; everything else is done here. */
	#follow(request: ReadRequest, seekTo: readonly SeekPoint[], chosen: readonly number[]): PlanStep {
		const { servers } = this.#options;
		const { shards } = servers;
		const points = pointsOfShards(seekTo, shards.length);
		// Something has to come, so that the rows can be counted.
		const columns = request.columns.length > 0 ? request.columns : [this.metadata.columns.physical[0]!.name];
		const header = pickColumns(this, columns);
		const { text: query } = this.#query({ ...request, columns });
		const followed = chosen.map((i): FollowedShard => {
			const shard = shards[i]!;
			const { host, port } = shard.addresses[0]!;
			const options = { shard: shard.part ?? { number: i + 1, count: shards.length } };
			const { by, point, text } = points[i]!;
			return {
				description: `server=${host}:${port},shard=${options.shard.number - 1}`,
				start: by === "time" ? new Date(Number(point)).toISOString() : text,
				ask: (start, context, signal) => servers.follow(shard, query, context, header, { ...options, signal, seekTo: start }),
			};
		});
		return new FollowRemoteStep(header, followed);
	}

	override async read(request: ReadRequest): Promise<PlanStep> {
		const { servers } = this.#options;
		const { shards } = servers;
		const { context, stage } = request;
		checkDepth(context);
		let chosen = await serversToRead(this.#sharding(context), shards.length, request);
		if (request.streaming) return this.#follow(request, request.streaming.seekTo, chosen);
		// Without groups there is a row also if no server has any, which one of them can compute as well.
		if (chosen.length === 0 && stage !== "fetch_columns") chosen = [0];
		const header = await this.#headerOf(request);
		const { settings } = context;
		const skipsMissing = settings.bool("skip_unavailable_shards");
		const { text, tables } = this.#query(request);
		const ask: AskShards = (last, signal) => {
			const throttler = readingThrottler(context);
			const throttle = throttler && ((bytes: number) => throttler.pass(bytes, context.counters, signal));
			const sent = Array.from(tables ?? [], ([name, { blocks }]) => ({ name, blocks }));
			return chosen.map(async function* (i) {
				const shard = shards[i]!;
				const options = {
					...(stage !== "fetch_columns" && { stage }),
					shard: shard.part ?? { number: i + 1, count: chosen.length },
					signal,
					tables: sent,
					throttle,
					onTotals: (block: Block) => {
						last.totals = chunkOf(block);
					},
					onExtremes: (block: Block) => {
						last.extremes = chunkOf(block);
					},
				};
				try {
					yield* servers.query(shard, text, context, header, options);
				} catch (error) {
					if (skipsMissing && error instanceof DbError && error.codeName === "ALL_CONNECTION_TRIES_FAILED") return;
					const isLate = error instanceof NetError && error.codeName === "SOCKET_TIMEOUT";
					throw isLate && settings.bool("async_socket_for_remote") ? new NetError("SOCKET_TIMEOUT", "Receive timeout expired") : error;
				}
			});
		};
		return new ReadFromRemoteStep(header, ask, chosen.length);
	}

	#sharding(context: QueryContext): Sharding | undefined {
		const { shardingKey, servers } = this.#options;
		if (!shardingKey) return undefined;
		const { actions, names } = new TableDescriber(this.metadata.columns, context).expressions([shardingKey], true);
		if (!isInteger(actions.get(names[0]!).type)) {
			throw new DbError("TYPE_MISMATCH", "Sharding key expression does not evaluate to an integer type");
		}
		return new Sharding(servers.shards.length, shardingKey, actions, names[0]!);
	}

	override async write(context: QueryContext): Promise<Sink> {
		checkDepth(context);
		const { settings } = context;
		const { servers, target, shardingKey } = this.#options;
		const { shards } = servers;
		const only = settings.number("insert_shard_id");
		const anyShard = this.#options.anyShard || settings.bool("insert_distributed_one_random_shard");
		if (!only && !anyShard && !shardingKey && shards.length > 1) {
			throw new DbError(
				"STORAGE_REQUIRES_PARAMETER",
				"Method write is not supported by storage Distributed with more than one shard and no sharding key provided",
			);
		}
		if (only > shards.length) throw new DbError("INVALID_SHARD_ID", "Shard id should be range from 1 to shard number");
		const { ordinary, physical } = this.metadata.columns;
		// Streams number their rows themselves.
		const header = (settings.bool("insert_allow_materialized_columns") ? physical : ordinary)
			.filter(({ name }) => name !== "_tp_sn")
			.map(({ name, type }) => ({ name, type }));
		const columns = header.map(({ name }) => backQuoteIfNeeded(name)).join(", ");
		const query = `INSERT INTO ${backQuoteIfNeeded(target.database)}.${backQuoteIfNeeded(target.name)} (${columns}) FORMAT Native`;
		const throttler = insertingThrottler(context);
		const throttle = throttler && ((bytes: number) => throttler.pass(bytes, context.counters, context.abort.signal));
		const options = {
			places: shards.map(({ addresses }) => addresses[0]!),
			open: (shard: number): Promise<RemoteInsert> => servers.insert(shards[shard]!, query, context, { throttle }),
			mostSeconds: settings.number("insert_distributed_timeout"),
			only: only > 0 ? only - 1 : undefined,
		};
		const anyOne = (): number => Math.floor(Math.random() * shards.length);
		return new RemoteSink(header, only > 0 ? () => only - 1 : shardingKey ? this.#sharding(context)! : anyOne, options);
	}
}
