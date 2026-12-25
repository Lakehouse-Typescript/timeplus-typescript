import type { Socket } from "node:net";
import { Block } from "../../common/block.ts";
import { ByteWriter } from "../../common/bytes.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { NetError } from "../../common/remote-errors.ts";
import type { Settings } from "../../common/settings.ts";
import { randomUuid } from "../../common/uuid.ts";
import { VERSION } from "../../common/version.ts";
import { type ClientInfo, QueryContext, type Session } from "../../interpreter/context.ts";
import { executeQuery, type QueryResult } from "../../interpreter/execute.ts";
import { type Stage, stages } from "../../interpreter/query.ts";
import type { RunningInsert } from "../../interpreter/statements/insert.ts";
import type { Chunk } from "../../processors/chunk.ts";
import { formatSettingsFrom } from "../../serialization/index.ts";
import type { PortMode, ServerCore } from "../core.ts";
import { errorClass, errorMessage } from "../error-text.ts";
import { ExternalTables } from "../external-tables.ts";
import { BlockInput } from "../wire/block-input.ts";
import { BlockOutput } from "../wire/block-output.ts";
import { ByteInput } from "../wire/byte-input.ts";
import { ByteOutput } from "../wire/byte-output.ts";
import { readClientInfo, type WireClientInfo } from "../wire/client-info.ts";
import { type Marks, marksOf } from "../wire/marks.ts";
import { networkCodec } from "../wire/network-codec.ts";
import { ClientPacket, INTERSERVER_USER, PROTOCOL_REVISION, revisions, ServerPacket } from "../wire/protocol.ts";
import { writeTableColumns } from "../wire/table-columns.ts";
import { readSettings, readTypedSettings, type WireSetting } from "../wire/wire-settings.ts";
import { type ConnectionLimits, connectionLimits, secondsUntilLate } from "./limits.ts";
import { ProfileEventsReport } from "./profile-events.ts";

/** One client that speaks the native protocol. */

/** Flags, watermark and sequence number, which our own clients get along with each block. */
const noMarks = { isOverflows: false, bucket: -1, marks: [0n, 0n, 0n] } as const;
/** What the server sends to a client that wants to see what it does with such a packet: 2 ** 63 - 1. */
const UNKNOWN_PACKET = (1n << 63n) - 1n;
const hello = { name: "proton", version: VERSION.split(".").map(Number) as [number, number, number] };

const unexpected = (packet: string): DbError =>
	new DbError("UNEXPECTED_PACKET_FROM_CLIENT", `Unexpected packet ${packet} received from client`);
const cancelledByClient = (): DbError =>
	new DbError("QUERY_WAS_CANCELLED_BY_CLIENT", "Received 'Cancel' packet from the client, canceling the query.");

/** A query as it was sent. */
interface WireQuery {
	readonly id: string;
	readonly client: WireClientInfo;
	readonly settings: readonly WireSetting[];
	/** How far the query is to be run. */
	readonly stage: Stage | undefined;
	readonly isCompressed: boolean;
	readonly text: string;
	readonly parameters: readonly WireSetting[];
}

/** The value of a parameter is sent as a literal in quotes. */
function parameterText({ value }: WireSetting): string {
	if (!/^'.*'$/s.test(value)) return value;
	const escapes: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", "0": "\0" };
	return value.slice(1, -1).replace(/\\(.)/gs, (_, character: string) => escapes[character] ?? character);
}

function passSettings(settings: Settings, passed: readonly WireSetting[], log: (message: string) => void): void {
	const known: [name: string, value: string][] = [];
	for (const setting of passed) {
		const { name, value, isImportant, isCustom } = setting;
		if (settings.has(name)) known.push([name, value]);
		else if (isCustom) settings.setCustom(name, parameterText(setting));
		else if (isImportant) throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}`);
		else log(`Unknown setting ${name}, skipping`);
	}
	settings.change(known);
}

const pause = (milliseconds: number): Promise<void> | undefined =>
	milliseconds > 0 ? new Promise((done) => setTimeout(done, milliseconds)) : undefined;

const wrongPort = (tcpPort: number | undefined, httpPort: number | undefined): string =>
	`HTTP/1.0 400 Bad Request\r\n\r\nPort ${tcpPort} is for the native protocol, which the client and the drivers speak.\r\n${
		httpPort ? `You must use port ${httpPort} for HTTP.\r\n` : ""
	}`;

export class TcpConnection {
	readonly #core: ServerCore;
	readonly #mode: PortMode;
	readonly #socket: Socket;
	readonly #input: ByteInput;
	readonly #output: ByteOutput;
	#revision = 0;
	#clientName = "";
	#session!: Session;
	/** Whether blocks that belong to no query are compressed: as those of the last query were. */
	#isCompressed = false;
	#limits: ConnectionLimits;

	constructor(core: ServerCore, socket: Socket, mode: PortMode) {
		this.#core = core;
		this.#mode = mode;
		this.#socket = socket;
		socket.setNoDelay(true);
		this.#input = new ByteInput(socket);
		this.#output = new ByteOutput(socket);
		this.#limits = this.#take(core.engine.settings);
	}

	#log(level: "error" | "information" | "debug", message: string): void {
		this.#core.engine.log(level, "TCPHandler", message);
	}

	/** Answers the client until it goes away. */
	async run(): Promise<void> {
		try {
			if (!(await this.#greet())) return;
			while (!this.#core.isStopping && (await this.#input.wait(1, this.#limits.idleTime)))
				if (!(await this.#core.answering(this.#answer()))) break;
		} catch (error) {
			const known = toDbError(error);
			if (known.codeName !== "ATTEMPT_TO_READ_AFTER_EOF") this.#log("error", known.display());
		} finally {
			this.#output.end();
		}
	}

	#send(write: (output: ByteWriter) => void, size = 64): Promise<void> | undefined {
		const output = new ByteWriter(size);
		write(output);
		return this.#output.send(output.view());
	}

	#sendException(error: DbError): void {
		const kind = errorClass(error);
		this.#send((output) => {
			output.varUInt(ServerPacket.exception);
			output.i32(error.code);
			output.string(kind);
			output.string(`${kind}: ${errorMessage(error)}`);
			output.string("");
			output.u8(0);
		});
	}

	async #greet(): Promise<boolean> {
		const input = this.#input;
		if (!(await input.wait(1))) return false;
		const packet = await input.varUInt();
		if (packet !== ClientPacket.hello) {
			// The first letter of `GET` or `POST`.
			if (packet === 0x47 || packet === 0x50) {
				const { http, table_http } = this.#core.ports;
				const text = wrongPort(this.#socket.localPort, this.#mode.isSnapshot ? table_http : http);
				this.#send((output) => output.text(text));
				return false;
			}
			throw new DbError("UNEXPECTED_PACKET_FROM_CLIENT", `Unexpected packet from client (expected Hello, got ${packet})`);
		}
		this.#clientName = await input.string();
		const version = [await input.varUInt(), await input.varUInt(), 0] as const;
		this.#revision = await input.varUInt();
		const database = await input.string();
		const user = await input.string();
		const password = await input.string();
		try {
			if (user === "") throw new DbError("UNEXPECTED_PACKET_FROM_CLIENT", "Unexpected packet from client (no user in Hello package)");
			if (user === INTERSERVER_USER && password === "") {
				throw new DbError("AUTHENTICATION_FAILED", "Interserver authentication failed (no salt/cluster secret)");
			}
			const { remoteAddress = "", remotePort = 0 } = this.#socket;
			const client: ClientInfo = {
				interface: "tcp",
				address: remoteAddress,
				port: remotePort,
				clientName: this.#clientName,
				version,
				revision: this.#revision,
			};
			this.#session = await this.#core.logIn(user, { kind: "password", password }, client);
			this.#sendHello();
			if (this.#revision >= revisions.addendum) await input.string();
			this.#limits = this.#take(this.#session.settings);
			if (database !== "") {
				this.#core.engine.catalog.getDatabase(database);
				this.#session.currentDatabase = database;
			}
		} catch (error) {
			const known = toDbError(error);
			if (known.codeName !== "ATTEMPT_TO_READ_AFTER_EOF") this.#sendException(known);
			throw known;
		}
		return true;
	}

	#sendHello(): void {
		const [major, minor, patch] = hello.version;
		const revision = this.#revision;
		this.#send((output) => {
			output.varUInt(ServerPacket.hello);
			output.string(hello.name);
			output.varUInt(major);
			output.varUInt(minor);
			output.varUInt(PROTOCOL_REVISION);
			if (revision >= revisions.timeZone) output.string(this.#core.engine.timeZone);
			if (revision >= revisions.displayName) output.string(this.#core.displayName);
			if (revision >= revisions.versionPatch) output.varUInt(patch);
			if (revision >= revisions.interserverNonce) output.u64(crypto.getRandomValues(new BigUint64Array(1))[0]!);
		});
	}

	/** The settings of the last query count until the next one. */
	#take(settings: Settings): ConnectionLimits {
		const limits = connectionLimits(settings);
		const { remoteAddress = "", remotePort = 0 } = this.#socket;
		this.#input.patience = { milliseconds: limits.receiving.timeout, address: `${remoteAddress}:${remotePort}` };
		this.#output.timeout = limits.sendTimeout;
		return limits;
	}

	/** Answers one packet. Returns false if the connection has to end. */
	async #answer(): Promise<boolean> {
		const packet = await this.#input.varUInt();
		switch (packet) {
			case ClientPacket.ping:
				this.#send((output) => output.varUInt(ServerPacket.pong));
				return true;
			case ClientPacket.cancel:
				return true;
			case ClientPacket.tablesStatusRequest:
				await this.#answerTablesStatus();
				return true;
			case ClientPacket.query:
				return new TcpQuery(this.#core, this.#mode, this.#parts()).run((isCompressed, settings) => {
					this.#isCompressed = isCompressed;
					if (settings) this.#limits = this.#take(settings);
				});
			case ClientPacket.ignoredPartUuids:
				await this.#input.take(16 * (await this.#input.varUInt()));
				return true;
			case ClientPacket.data:
			case ClientPacket.scalar:
				await this.#input.string();
				await new BlockInput(this.#input, this.#isCompressed, { revision: this.#revision }).read();
				throw unexpected("Data");
			case ClientPacket.hello:
				throw unexpected("Hello");
			default:
				throw new DbError("UNKNOWN_PACKET_FROM_CLIENT", `Unknown packet ${packet} from client`);
		}
	}

	#parts(): ConnectionParts {
		return {
			input: this.#input,
			output: this.#output,
			revision: this.#revision,
			session: this.#session,
			isProton: this.#clientName.startsWith(hello.name),
			limits: this.#limits,
			send: (write, size) => this.#send(write, size),
			sendException: (error) => this.#sendException(error),
			log: (level, message) => this.#log(level, message),
		};
	}

	async #answerTablesStatus(): Promise<void> {
		const input = this.#input;
		const count = await input.varUInt();
		const names: { database: string; name: string }[] = [];
		for (let i = 0; i < count; i++) names.push({ database: await input.string(), name: await input.string() });
		const { catalog } = this.#core.engine;
		const known = names.flatMap((id) => {
			const table = catalog.find({ database: id.database || this.#session.currentDatabase, name: id.name });
			return table ? [{ id, table }] : [];
		});
		this.#send((output) => output.varUInt(ServerPacket.tablesStatusResponse));
		await pause(this.#limits.pauses.tablesStatus);
		this.#send((output) => {
			output.varUInt(known.length);
			for (const { id, table } of known) {
				output.string(id.database);
				output.string(id.name);
				const isStream = table.engine === "Stream";
				output.u8(isStream ? 1 : 0);
				if (isStream) output.varUInt(0);
			}
		});
	}
}

/** What a query needs of its connection. */
interface ConnectionParts {
	readonly input: ByteInput;
	readonly output: ByteOutput;
	readonly revision: number;
	readonly session: Session;
	/** The client understands marks in blocks. */
	readonly isProton: boolean;
	/** Those of the query before, or of the session. */
	readonly limits: ConnectionLimits;
	send(write: (output: ByteWriter) => void, size?: number): Promise<void> | undefined;
	sendException(error: DbError): void;
	log(level: "error" | "information" | "debug", message: string): void;
}

/** One query, from its packet to the end of the answer. */
class TcpQuery {
	readonly #core: ServerCore;
	readonly #mode: PortMode;
	readonly #connection: ConnectionParts;
	#context!: QueryContext;
	#blocks!: BlockOutput;
	#events!: ProfileEventsReport;
	#isCompressed = false;
	/** False while the client may send more blocks. */
	#hasAllData = false;
	/** The first cancel only asks for what is there so far. */
	#ignoresCancel = false;
	#sentProgress = [0, 0, 0, 0, 0];
	#sentTime = performance.now();
	#limits: ConnectionLimits;
	/** Whether the client is told from time to time how far the query is. */
	#isPulling = false;
	/** How many blocks are sent before {@link UNKNOWN_PACKET}. */
	#blocksLeft = 0;

	constructor(core: ServerCore, mode: PortMode, connection: ConnectionParts) {
		this.#core = core;
		this.#mode = mode;
		this.#connection = connection;
		this.#limits = connection.limits;
	}

	#sendBlock(block: Block, marks?: Marks): Promise<void> | undefined {
		const { output, send } = this.#connection;
		if (this.#blocksLeft === 1) send((packet) => packet.varUInt(UNKNOWN_PACKET));
		if (this.#blocksLeft > 0) this.#blocksLeft--;
		return output.send(this.#blocks.packet(ServerPacket.data, block, "", false, marks));
	}

	/** Waits for the next packet with data. */
	async #waitForPacket(): Promise<void> {
		const { input } = this.#connection;
		const { receiving } = this.#limits;
		const waited = secondsUntilLate(receiving);
		if ((await input.wait(1, waited * 1000)) || input.isAtEnd) return;
		const text = `Waited for ${waited} seconds, timeout is ${Math.floor(receiving.timeout / 1000)} seconds.`;
		throw new NetError("SOCKET_TIMEOUT", `Timeout exceeded while receiving data from client. ${text}`);
	}

	/** Tells the connection of what later packets have to know. */
	async run(tell: (isCompressed: boolean, settings?: Settings) => void): Promise<boolean> {
		const { input, send, sendException, log, limits } = this.#connection;
		const query = await this.#read();
		tell((this.#isCompressed = query.isCompressed));
		let tables: ExternalTables | undefined;
		try {
			this.#prepare(query);
			await pause(limits.pauses.query);
			tell(this.#isCompressed, this.#context.settings);
			this.#limits = connectionLimits(this.#context.settings);
			this.#blocksLeft = this.#limits.blockOfUnknownPacket;
			tables = new ExternalTables(this.#context);
			await this.#readExternalTables(tables);
			this.#hasAllData = true;
			await this.#execute(query.text);
			send((output) => output.varUInt(ServerPacket.endOfStream));
			return true;
		} catch (thrown) {
			const error = toDbError(thrown);
			if (error.codeName === "QUERY_WAS_CANCELLED_BY_CLIENT") {
				log("information", error.message);
				send((output) => output.varUInt(ServerPacket.endOfStream));
			} else {
				log("error", error.display());
				if (error.codeName === "UNKNOWN_PACKET_FROM_CLIENT" || input.isAtEnd) return false;
				sendException(error);
			}
			if (!this.#hasAllData) await this.#skipData();
			return error.codeName !== "UNEXPECTED_PACKET_FROM_CLIENT" && error.codeName !== "USER_EXPIRED";
		} finally {
			input.onChange = undefined;
			tables?.clear();
		}
	}

	async #read(): Promise<WireQuery> {
		const { input, revision } = this.#connection;
		const id = await input.string();
		const client = await readClientInfo(input);
		const settings = await (revision < revisions.settingsAsStrings ? readTypedSettings(input) : readSettings(input));
		if (revision >= revisions.interserverSecret) await input.string(32);
		const stage = stages[await input.varUInt()];
		const isCompressed = (await input.varUInt()) !== 0;
		const text = await input.string();
		const parameters = revision >= revisions.parameters ? await readSettings(input) : [];
		return { id, client, settings, stage, isCompressed, text, parameters };
	}

	#prepare({ id, client, settings: passed, stage, text, parameters: given }: WireQuery): void {
		const { session, revision, isProton, log } = this.#connection;
		const settings = session.settings.clone();
		passSettings(settings, passed, (message) => log("information", message));
		if (this.#mode.isSnapshot) settings.set("query_mode", "snapshot");
		const parameters = new Map(session.parameters);
		for (const parameter of given) parameters.set(parameter.name, parameterText(parameter));
		this.#context = new QueryContext(session, {
			queryId: id || randomUuid(),
			settings,
			parameters,
			...(stage !== "complete" && { stage }),
		});
		this.#context.text = text;
		if (client.queryKind === 2) {
			this.#context.origin = { initialQueryId: client.initialQueryId, distributedDepth: client.distributedDepth };
		}
		this.#ignoresCancel = settings.bool("partial_result_on_first_cancel");
		this.#events = new ProfileEventsReport(this.#context.counters, this.#core.displayName);
		this.#blocks = new BlockOutput({
			revision,
			codec: this.#isCompressed ? networkCodec(settings) : undefined,
			settings: formatSettingsFrom(settings),
			removeLowCardinality: !settings.bool("low_cardinality_allow_in_native_format"),
			...(isProton && { info: noMarks }),
		});
	}

	#cancel(): void {
		if (this.#ignoresCancel) {
			this.#ignoresCancel = false;
			return;
		}
		this.#hasAllData = true;
		throw cancelledByClient();
	}

	/** Reads packets up to the next block, which is empty at the end of the data. */
	async #readBlock(blocks: BlockInput): Promise<{ name: string; block: Block; isScalar: boolean } | undefined> {
		const { input, send } = this.#connection;
		for (;;) {
			await this.#waitForPacket();
			const packet = await input.varUInt();
			switch (packet) {
				case ClientPacket.data:
				case ClientPacket.scalar: {
					const name = await input.string();
					const block = await blocks.read();
					if (block.columns.length > 0) return { name, block, isScalar: packet === ClientPacket.scalar };
					this.#hasAllData = true;
					return undefined;
				}
				case ClientPacket.ping:
					send((output) => output.varUInt(ServerPacket.pong));
					break;
				case ClientPacket.cancel:
					this.#cancel();
					break;
				case ClientPacket.query:
					throw unexpected("Query");
				case ClientPacket.hello:
					throw unexpected("Hello");
				case ClientPacket.tablesStatusRequest:
					throw unexpected("TablesStatusRequest");
				case ClientPacket.ignoredPartUuids:
					throw unexpected("IgnoredPartUUIDs");
				default:
					throw new DbError("UNKNOWN_PACKET_FROM_CLIENT", `Unknown packet ${packet} from client`);
			}
		}
	}

	#blockInput(header?: Block["header"]): BlockInput {
		const { input, revision } = this.#connection;
		const settings = formatSettingsFrom(this.#context.settings);
		return new BlockInput(input, this.#isCompressed, { revision, settings, ...(header && { header }) });
	}

	async #readExternalTables(tables: ExternalTables): Promise<void> {
		const blocks = this.#blockInput();
		for (let next = await this.#readBlock(blocks); next; next = await this.#readBlock(blocks)) {
			if (next.isScalar) this.#context.scalars.set(next.name, next.block);
			else await tables.write(next.name, next.block);
		}
		// Which of several servers this is, for a query that another one splits among them.
		const [shardNumber, shardCount] = ["_shard_num", "_shard_count"].map((name) =>
			this.#context.scalars.get(name)?.columns[0]?.column.get(0),
		);
		if (shardNumber && shardCount) {
			this.#context.origin = { ...this.#context.origin, shardNumber: Number(shardNumber), shardCount: Number(shardCount) };
		}
	}

	/** Reads what the client sends although nobody wants it any more. */
	async #skipData(): Promise<void> {
		const { input } = this.#connection;
		const blocks = new BlockInput(input, this.#isCompressed, { revision: this.#connection.revision });
		while (await this.#readBlock(blocks));
	}

	/** While a query runs, the client can only cancel it or go away. */
	#watch(): void {
		const { input } = this.#connection;
		const { abort } = this.#context;
		const look = (): void => {
			while (input.available > 0 && input.peek() === ClientPacket.cancel) {
				input.skip(1);
				if (this.#ignoresCancel) this.#ignoresCancel = false;
				else abort.abort(cancelledByClient());
			}
			if (input.isAtEnd) abort.abort(new DbError("ABORTED", "Client has dropped the connection, cancel the query."));
		};
		input.onChange = look;
		look();
	}

	async #execute(text: string): Promise<void> {
		this.#watch();
		const delay = Math.max(1, this.#context.settings.number("interactive_delay") / 1000);
		const timer = setInterval(() => {
			if (this.#isPulling && !this.#connection.output.isBusy) this.#sendState();
		}, delay);
		try {
			this.#isPulling = /^\s*insert\b/i.test(text);
			const result = await executeQuery(text, this.#context);
			this.#isPulling = result.rows !== undefined;
			if (result.insert) await this.#receive(result.insert);
			else if (result.rows) await this.#sendRows(result, result.rows);
			else if (result.statement.kind === "insert") this.#sendState();
		} finally {
			clearInterval(timer);
		}
	}

	async #receive(insert: RunningInsert): Promise<void> {
		const { input, revision, send } = this.#connection;
		input.onChange = undefined;
		const { settings, insertTable } = this.#context;
		try {
			if (revision >= revisions.columnDefaults && settings.bool("input_format_defaults_for_omitted_fields") && insertTable) {
				const columns = writeTableColumns(insert.table.metadata.columns);
				send((packet) => {
					packet.varUInt(ServerPacket.tableColumns);
					packet.string("");
					packet.string(columns);
				});
			}
			this.#sendBlock(Block.empty(insert.header));
			this.#hasAllData = false;
			const blocks = this.#blockInput(insert.header);
			for (let next = await this.#readBlock(blocks); next; next = await this.#readBlock(blocks)) {
				await insert.write(next.block);
				this.#sendInsertEvents();
			}
			await insert.finish();
		} catch (error) {
			insert.abort(error);
			throw error;
		}
		this.#sendInsertEvents();
	}

	async #sendRows({ header, format }: QueryResult, rows: NonNullable<QueryResult["rows"]>): Promise<void> {
		const { output, send } = this.#connection;
		const blockOf = ({ columns, rows: count }: Chunk): Block =>
			new Block(
				header.map(({ name, type }, i) => ({ name, type, column: columns[i]! })),
				count,
			);
		const isShown = format !== "Null";
		// Another server that goes on with the query wants to know how far this one is, also when there are no rows.
		const isForServer = this.#connection.isProton && this.#context.settings.bool("remote_fetch");
		const waitsBefore = this.#context.settings.number("sleep_in_send_data_ms");
		let [count, blocks, bytes] = [0, 0, 0];
		try {
			await this.#sendBlock(Block.empty(header));
			for await (const chunk of rows) {
				const { sequence } = chunk.context ?? {};
				if (chunk.rows === 0 && !(isForServer && sequence !== undefined)) continue;
				count += chunk.rows;
				blocks++;
				bytes += chunk.byteSize;
				const marks = isForServer ? marksOf(chunk.context) : undefined;
				if (!isShown) continue;
				if (chunk.rows > 0 && waitsBefore > 0) {
					this.#isPulling = false;
					await pause(waitsBefore);
					this.#isPulling = true;
				}
				await this.#sendBlock(blockOf(chunk), marks);
			}
		} finally {
			rows.close();
		}
		const [totals, extremes] = [rows.totals(), rows.extremes()];
		if (totals) output.send(this.#blocks.packet(ServerPacket.totals, blockOf(totals)));
		if (extremes) output.send(this.#blocks.packet(ServerPacket.extremes, blockOf(extremes)));
		const { rowsBeforeLimit } = rows;
		send((packet) => {
			packet.varUInt(ServerPacket.profileInfo);
			for (const value of [count, blocks, bytes]) packet.varUInt(value);
			packet.u8(rowsBeforeLimit === undefined ? 0 : 1);
			packet.varUInt(rowsBeforeLimit ?? 0);
			packet.u8(1);
		});
		this.#sendState();
		this.#sendBlock(new Block([], 0));
		this.#sendProgress();
	}

	#sendState(): void {
		this.#sendProgress();
		if (this.#connection.revision >= revisions.profileEvents) this.#sendEvents();
	}

	#sendInsertEvents(): void {
		if (this.#connection.revision >= revisions.profileEventsInInsert) this.#sendEvents();
	}

	#sendEvents(): void {
		this.#connection.output.send(this.#blocks.packet(ServerPacket.profileEvents, this.#events.next(), "", true));
	}

	#sendProgress(): void {
		const { readRows, readBytes, totalRowsToRead, writtenRows, writtenBytes } = this.#context.progress;
		const now = [readRows, readBytes, totalRowsToRead, writtenRows, writtenBytes];
		const time = performance.now();
		this.#connection.send((output) => {
			output.varUInt(ServerPacket.progress);
			for (const [i, value] of now.entries()) output.varUInt(Math.max(0, value - this.#sentProgress[i]!));
			if (this.#connection.revision >= revisions.timeInProgress) output.varUInt(Math.round((time - this.#sentTime) * 1e6));
		});
		this.#sentProgress = now;
		this.#sentTime = time;
	}
}
