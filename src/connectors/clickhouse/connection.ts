import { Block } from "../../common/block.ts";
import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import type { CompressionCodec } from "../../common/compression/index.ts";
import { DbError } from "../../common/errors.ts";
import { NetError, RemoteFailure } from "../../common/remote-errors.ts";
import { VERSION } from "../../common/version.ts";
import type { ClickHouseTypes } from "../../formats/index.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import { BlockInput } from "../../server/wire/block-input.ts";
import { BlockOutput } from "../../server/wire/block-output.ts";
import { ByteInput } from "../../server/wire/byte-input.ts";
import { emptyClientInfo, writeClientInfo } from "../../server/wire/client-info.ts";
import { ClientPacket, revisions, ServerPacket, serverPacketName } from "../../server/wire/protocol.ts";
import { type Connection, ConnectionError, type Host, type TlsOptions } from "../host.ts";
import type { Poolable } from "../pool.ts";
import { within } from "../timing.ts";
import { ConnectionFlow } from "./flow.ts";

/** A connection to a server of ClickHouse. Texts are byte strings. */

/** The version of the protocol. ClickHouse and Proton have gone different ways since then. */
const REVISION = 54460;
const [major, minor] = VERSION.split(".").map(Number) as [number, number];

export interface ClickHouseOptions {
	readonly host: string;
	readonly port: number;
	readonly user: string;
	readonly password: string;
	/** Empty for the one of the user. */
	readonly database: string;
	/** Compresses the blocks that are sent, and asks for the same. */
	readonly codec: CompressionCodec | undefined;
	readonly tls: TlsOptions | undefined;
	readonly settings: FormatSettings;
	/** Milliseconds until a new connection counts as failed. */
	readonly connectTimeout: number;
	/** Milliseconds that the server may be silent. */
	readonly timeout: number;
}

const reasons: Partial<Record<ConnectionError["reason"], string>> = {
	refused: "Connection refused",
	reset: "Connection reset by peer",
	closed: "Connection reset by peer",
	unreachable: "No route to host",
};

export class ClickHouseConnection implements Poolable {
	readonly #options: ClickHouseOptions;
	readonly #connection: Connection;
	readonly #input: ByteInput;
	readonly #blocks: BlockInput;
	/** Events and logs are never compressed. */
	readonly #plainBlocks: BlockInput;
	#revision = REVISION;
	#isOpen = true;
	#isBusy = false;

	private constructor(connection: Connection, options: ClickHouseOptions, revision: number, input: ByteInput) {
		this.#options = options;
		this.#connection = connection;
		this.#input = input;
		this.#revision = revision;
		const readOptions = { revision, settings: options.settings, fromClickhouse: true };
		this.#blocks = new BlockInput(input, options.codec !== undefined, readOptions);
		this.#plainBlocks = new BlockInput(input, false, readOptions);
	}

	static async open(host: Host, options: ClickHouseOptions): Promise<ClickHouseConnection> {
		const { host: name, port, connectTimeout, tls } = options;
		const place = `${name}:${port}`;
		let connection: Connection;
		try {
			connection = await host.connect({ host: name, port }, { timeout: connectTimeout, tls });
		} catch (error) {
			throw connectError(error, name, place, connectTimeout);
		}
		try {
			const input = new ByteInput(new ConnectionFlow(connection));
			const late = (): Error => new NetError("SOCKET_TIMEOUT", `Timeout exceeded while reading from socket (${place})`);
			const revision = await within(greet(connection, input, options, place), options.timeout, late);
			return new ClickHouseConnection(connection, options, revision, input);
		} catch (error) {
			connection.close();
			throw error;
		}
	}

	get isFree(): boolean {
		return this.#isOpen && !this.#isBusy && !this.#input.isAtEnd;
	}

	close(): void {
		this.#isOpen = false;
		this.#connection.close();
	}

	get #place(): string {
		return `${this.#options.host}:${this.#options.port}`;
	}

	async #send(write: (output: ByteWriter) => void): Promise<void> {
		const output = new ByteWriter(1024);
		write(output);
		await this.#sendBytes(output.view());
	}

	async #sendBytes(bytes: Uint8Array): Promise<void> {
		try {
			await this.#connection.write(bytes);
		} catch (error) {
			this.close();
			const reason = (error instanceof ConnectionError && reasons[error.reason]) || (error as Error).message;
			throw new NetError("NETWORK_ERROR", `${reason}, while writing to socket (${this.#place})`);
		}
	}

	/** Sends a statement and says that there are no other tables for it. */
	async #ask(text: string, output: BlockOutput): Promise<void> {
		this.#isBusy = true;
		await this.#send((packet) => {
			packet.varUInt(ClientPacket.query);
			packet.string("");
			writeClientInfo(packet, emptyClientInfo());
			// Neither settings nor a secret that servers share.
			packet.string("");
			packet.string("");
			// The query is computed to its end.
			packet.varUInt(2);
			packet.varUInt(this.#options.codec ? 1 : 0);
			packet.string(text);
			if (this.#revision >= revisions.parameters) packet.string("");
			packet.append(output.packet(ClientPacket.data, new Block([], 0)));
		});
	}

	#output(clickhouse: ClickHouseTypes): BlockOutput {
		const { codec, settings } = this.#options;
		return new BlockOutput({ revision: this.#revision, codec, settings, clickhouse });
	}

	/** The next block, or nothing at the end. */
	async #receive(): Promise<Block | undefined> {
		const input = this.#input;
		for (;;) {
			if (!(await input.wait(1, this.#options.timeout))) {
				this.close();
				if (input.isAtEnd) throw this.#lost();
				const seconds = Math.floor(this.#options.timeout / 1000);
				const reason = `Waited for ${seconds} seconds, timeout is ${seconds} seconds`;
				throw new DbError("TIMEOUT_EXCEEDED", `Timeout exceeded while receiving data from server. ${reason}`);
			}
			const packet = await input.varUInt();
			switch (packet) {
				case ServerPacket.data:
				case ServerPacket.totals:
				case ServerPacket.extremes: {
					await input.string();
					const block = await this.#blocks.read();
					if (packet === ServerPacket.data) return block;
					break;
				}
				case ServerPacket.log:
				case ServerPacket.profileEvents:
					await input.string();
					await this.#plainBlocks.read();
					break;
				case ServerPacket.progress:
					await skipProgress(input, this.#revision);
					break;
				case ServerPacket.profileInfo:
					for (let i = 0; i < 3; i++) await input.varUInt();
					await input.u8();
					await input.varUInt();
					await input.u8();
					break;
				case ServerPacket.tableColumns:
					await input.string();
					await input.string();
					break;
				case ServerPacket.partUuids:
					await input.take(16 * (await input.varUInt()));
					break;
				case ServerPacket.endOfStream:
					this.#isBusy = false;
					return undefined;
				case ServerPacket.exception:
					this.#isBusy = false;
					throw await readFailure(input, this.#place);
				default:
					this.close();
					throw new DbError("UNKNOWN_PACKET_FROM_SERVER", `Unknown packet ${packet} from server ${this.#place}`);
			}
		}
	}

	#lost(): NetError {
		return new NetError("ATTEMPT_TO_READ_AFTER_EOF", `Attempt to read after eof: while receiving packet from ${this.#place}`);
	}

	/** Asks for rows. Some blocks have none. The connection is free when all of them have been read. */
	async *query(text: string): AsyncGenerator<Block, void> {
		await this.#ask(text, this.#output({ typeNames: new Map() }));
		for (let block = await this.#receive(); block; block = await this.#receive()) yield block;
	}

	/** Runs `INSERT INTO … VALUES` with one block of rows. */
	async insert(text: string, block: Block, types: ClickHouseTypes): Promise<void> {
		const output = this.#output(types);
		await this.#ask(text, output);
		// The columns that the server waits for.
		await this.#receive();
		await this.#sendBytes(output.packet(ClientPacket.data, block));
		await this.#sendBytes(output.packet(ClientPacket.data, new Block([], 0)));
		while (await this.#receive());
	}

	/** Ends the query that is underway. The connection is of no use after that. */
	async cancel(): Promise<void> {
		if (this.#isBusy && this.#isOpen) await this.#send((output) => output.varUInt(ClientPacket.cancel)).catch(() => {});
		this.close();
	}

	async ping(): Promise<boolean> {
		if (!this.isFree) return false;
		const input = this.#input;
		this.#isBusy = true;
		try {
			await this.#send((output) => output.varUInt(ClientPacket.ping));
			for (;;) {
				if (!(await input.wait(1, this.#options.connectTimeout))) break;
				const packet = await input.varUInt();
				if (packet === ServerPacket.progress) await skipProgress(input, this.#revision);
				else {
					this.#isBusy = packet !== ServerPacket.pong;
					break;
				}
			}
		} catch {
			// The answer is below.
		}
		return this.isFree;
	}
}

async function skipProgress(input: ByteInput, revision: number): Promise<void> {
	const count = revision >= revisions.timeInProgress ? 6 : 5;
	for (let i = 0; i < count; i++) await input.varUInt();
}

async function readFailure(input: ByteInput, place: string): Promise<RemoteFailure> {
	const code = new ByteReader(await input.take(4)).i32();
	const name = await input.string();
	const message = await input.string();
	await input.string();
	await input.u8();
	const kind = name === "DB::Exception" ? "" : `${name}. `;
	return new RemoteFailure({ code, text: `DB::Exception: Received from ${place}. ${kind}${message}.` });
}

/** Both sides say who they are. Gives the version of the protocol that both know. */
async function greet(connection: Connection, input: ByteInput, options: ClickHouseOptions, place: string): Promise<number> {
	const { user, password, database } = options;
	const hello = new ByteWriter(256);
	hello.varUInt(ClientPacket.hello);
	hello.string("proton Proton");
	hello.varUInt(major);
	hello.varUInt(minor);
	hello.varUInt(REVISION);
	hello.string(database);
	hello.string(user || "default");
	hello.string(password);
	await connection.write(hello.view());
	if (!(await input.wait(1))) throw new NetError("NETWORK_ERROR", `Net Exception: Connection reset by peer (${place})`);
	const packet = await input.varUInt();
	if (packet === ServerPacket.exception) throw await readFailure(input, place);
	if (packet !== ServerPacket.hello) {
		const expected = `(expected Hello or Exception, got ${serverPacketName(packet)})`;
		throw new NetError("UNEXPECTED_PACKET_FROM_SERVER", `Unexpected packet from server ${place} ${expected}: (${place})`);
	}
	await input.string();
	await input.varUInt();
	await input.varUInt();
	const revision = Math.min(REVISION, await input.varUInt());
	await input.string();
	await input.string();
	await input.varUInt();
	if (revision >= revisions.addendum) {
		const addendum = new ByteWriter(8);
		addendum.string("");
		await connection.write(addendum.view());
	}
	return revision;
}

function connectError(cause: unknown, host: string, place: string, timeout: number): NetError {
	const { reason, message } = cause instanceof ConnectionError ? cause : { reason: "other", message: (cause as Error).message };
	const known = reasons[reason as ConnectionError["reason"]];
	if (reason === "unknown host") return new NetError("DNS_ERROR", `Not found address of host: ${host}: (${place})`, { cause });
	if (reason === "timeout") {
		const text = `Timeout: connect timed out: ${place} (${place}, connection timeout ${timeout} ms)`;
		return new NetError("SOCKET_TIMEOUT", text, { cause });
	}
	if (reason !== "tls") return new NetError("NETWORK_ERROR", `${known ?? message} (${place})`, { cause });
	const [, number, library, rest] = /error:(\w+):([^:]*):[^:]*:([^:]*)/.exec(message) ?? [];
	return new NetError("NETWORK_ERROR", `SSL Exception: ${number ? `error:${number}:${library}::${rest}` : message} (${place})`, { cause });
}
