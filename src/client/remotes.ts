import { Block, type Header } from "../common/block.ts";
import { toDbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import { randomUuid } from "../common/uuid.ts";
import { VERSION } from "../common/version.ts";
import {
	type RemoteDatabase,
	type RemoteDatabases,
	type RemoteInsert,
	type RemoteQueryOptions,
	requireRemote,
} from "../dictionaries/sources/remote.ts";
import type { FunctionContext } from "../functions/function.ts";
import { castColumn } from "../interpreter/cast.ts";
import { stages } from "../interpreter/query.ts";
import { Chunk } from "../processors/chunk.ts";
import type { Configuration } from "../server/config/node.ts";
import { readMarks } from "../server/wire/marks.ts";
import { matchColumns } from "../storage/remote/match-columns.ts";
import { types } from "../types/index.ts";
import { NetError, RemoteFailure } from "./errors.ts";
import { type Packet, TcpLink } from "./link.ts";
import { ClientTls } from "./tls.ts";

/** What casts need to know of a query. */
function contextOf(settings: Settings): FunctionContext {
	return {
		settings,
		queryStart: BigInt(Date.now()) * 1_000_000n,
		timeZone: settings.string("session_timezone") || "UTC",
		currentDatabase: "default",
		currentUser: "",
		queryId: "",
		storage: new Map(),
	};
}

function convert(block: Block, header: Header | undefined, context: FunctionContext): Block {
	if (!header) return block;
	const positions = matchColumns(block.columns, header);
	return new Block(
		header.map(({ name, type }, i) => {
			const given = block.columns[positions[i]!]!;
			return { name, type, column: castColumn(given.column, given.type, type, context).full() };
		}),
		block.rows,
	);
}

/** Gives what encrypts connections. */
type Encryption = () => ClientTls;

/** Opens a connection to one of the copies of a database. Each gets as many tries as `connections_with_failover_max_tries` says. */
async function open(database: RemoteDatabase, encryption: Encryption, { throttle }: RemoteQueryOptions = {}): Promise<TcpLink> {
	const { settings, addresses, quotaKey, isSecure } = database;
	const tls = isSecure ? encryption() : undefined;
	const tries = Math.max(1, settings.number("connections_with_failover_max_tries"));
	const failures: string[] = [];
	const sorted = [...addresses].sort((a, b) => a.priority - b.priority);
	for (let i = 0; i < tries; i++) {
		for (const address of sorted) {
			const { user, password } = address;
			const link = new TcpLink({
				addresses: [address],
				user,
				password,
				database: database.database,
				quotaKey,
				tls,
				isCompressed: undefined,
				connectTimeout: Math.max(1, settings.number(tls ? "connect_timeout_with_failover_secure_ms" : "connect_timeout_with_failover_ms")),
				handshakeTimeout: settings.number("handshake_timeout_ms"),
				receiveTimeout: settings.number("receive_timeout") * 1000,
				sendTimeout: settings.number("send_timeout") * 1000,
				throttle,
			});
			try {
				await link.open();
				return link;
			} catch (thrown) {
				link.close();
				const error = toDbError(thrown);
				if (!(error instanceof NetError)) throw error;
				failures.push(`${error.display()} (version ${VERSION})\n`);
			}
		}
	}
	throw new NetError(
		"ALL_CONNECTION_TRIES_FAILED",
		`All connection tries failed. usable_count=0 min_entries=1 Log: \n\n${failures.join("")}\n`,
	);
}

const number = (name: string, value: number): Block => new Block([{ name, type: types.uint32, column: types.uint32.columnOf([value]) }], 1);

async function start(link: TcpLink, { settings }: RemoteDatabase, text: string, options: RemoteQueryOptions = {}): Promise<void> {
	const { stage, shard, initial, tables = [] } = options;
	await link.sendQuery({
		text,
		id: randomUuid(),
		settings,
		parameters: new Map(),
		...(initial && { initial }),
		...(stage && { stage: stages.indexOf(stage) }),
	});
	if (shard) {
		await link.sendScalar("_shard_num", number("_shard_num", shard.number));
		await link.sendScalar("_shard_count", number("_shard_count", shard.count));
	}
	for (const { name, blocks } of tables) for (const block of blocks) await link.sendBlock(block, name);
	await link.sendBlock(undefined);
}

/** The next packet that is not an error. */
async function next(link: TcpLink): Promise<Packet> {
	const packet = await link.receive();
	if (packet.kind === "exception") throw new RemoteFailure(packet.error);
	return packet;
}

type DataPacket = Extract<Packet, { block: Block }>;

/** The packets with rows, or with marks that say how far the server is. */
async function* receive(
	database: RemoteDatabase,
	encryption: Encryption,
	query: string,
	options: RemoteQueryOptions,
): AsyncGenerator<DataPacket, void> {
	const link = await open(database, encryption, options);
	options.signal?.addEventListener("abort", () => link.close());
	try {
		if (options.signal?.aborted) return;
		await start(link, database, query, options);
		for (let packet = await next(link); packet.kind !== "end"; packet = await next(link)) {
			if (packet.kind !== "data" && packet.kind !== "totals" && packet.kind !== "extremes") continue;
			if (packet.block.rows > 0 || packet.marks?.[0]) yield packet;
		}
	} finally {
		link.close();
	}
}

async function* ask(
	database: RemoteDatabase,
	encryption: Encryption,
	query: string,
	header?: Header,
	options: RemoteQueryOptions = {},
): AsyncGenerator<Block, void> {
	const context = contextOf(database.settings);
	for await (const packet of receive(database, encryption, query, options)) {
		if (packet.block.rows === 0) continue;
		const block = convert(packet.block, header, context);
		if (packet.kind === "data") yield block;
		else if (packet.kind === "totals") options.onTotals?.(block);
		else options.onExtremes?.(block);
	}
}

async function* follow(
	database: RemoteDatabase,
	encryption: Encryption,
	query: string,
	header: Header,
	options: RemoteQueryOptions,
): AsyncGenerator<Chunk, void> {
	const context = contextOf(database.settings);
	for await (const { block, marks } of receive(database, encryption, query, options)) {
		const { columns, rows } = block.rows > 0 ? convert(block, header, context) : Block.empty(header);
		yield new Chunk(
			columns.map(({ column }) => column),
			rows,
			marks && readMarks(marks),
		);
	}
}

async function insert(
	database: RemoteDatabase,
	encryption: Encryption,
	query: string,
	options: RemoteQueryOptions = {},
): Promise<RemoteInsert> {
	const link = await open(database, encryption, options);
	const context = contextOf(database.settings);
	try {
		await start(link, database, query, options);
		let packet = await next(link);
		while (packet.kind !== "data") packet = await next(link);
		const header = packet.block.columns.map(({ name, type }) => ({ name, type }));
		return {
			header,
			async write(block) {
				if (link.hasAnswer) await next(link);
				if (block.rows > 0) await link.sendBlock(convert(block, header, context));
			},
			async finish() {
				try {
					await link.sendBlock(undefined);
					while ((await next(link)).kind !== "end");
				} finally {
					link.close();
				}
			},
			abort: () => link.close(),
		};
	} catch (error) {
		link.close();
		throw error;
	}
}

/** Asks servers of Timeplus and ClickHouse with their native protocol. Other databases are left to `others`. */
export class NativeRemotes implements RemoteDatabases {
	readonly #others: RemoteDatabases | undefined;
	readonly #config: Configuration | undefined;
	#tls: ClientTls | undefined;

	/** `config` says with `openSSL.client` how to encrypt. Without it a server has to have a certificate that the system trusts. */
	constructor({ others, config }: { readonly others?: RemoteDatabases; readonly config?: Configuration } = {}) {
		this.#others = others;
		this.#config = config;
	}

	/** The files with certificates are read when they are needed for the first time. */
	readonly #encryption: Encryption = () => {
		this.#tls ??= new ClientTls(this.#config);
		return this.#tls;
	};

	query(database: RemoteDatabase, query: string, header?: Header, options?: RemoteQueryOptions): AsyncIterable<Block> {
		if (database.kind === "timeplus" || database.kind === "clickhouse") return ask(database, this.#encryption, query, header, options);
		return requireRemote(this.#others, database).query(database, query, header, options);
	}

	follow(database: RemoteDatabase, query: string, header: Header, options: RemoteQueryOptions = {}): AsyncIterable<Chunk> {
		return follow(database, this.#encryption, query, header, options);
	}

	insert(database: RemoteDatabase, query: string, options?: RemoteQueryOptions): Promise<RemoteInsert> {
		return insert(database, this.#encryption, query, options);
	}
}
