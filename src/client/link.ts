import { connect, type Socket } from "node:net";
import { Block } from "../common/block.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError, SystemError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import { VERSION } from "../common/version.ts";
import type { Statement } from "../parser/index.ts";
import { formatSettingsFrom } from "../serialization/index.ts";
import { BlockInput } from "../server/wire/block-input.ts";
import { BlockOutput } from "../server/wire/block-output.ts";
import { ByteInput } from "../server/wire/byte-input.ts";
import { ByteOutput } from "../server/wire/byte-output.ts";
import { emptyClientInfo, writeClientInfo } from "../server/wire/client-info.ts";
import type { Marks } from "../server/wire/marks.ts";
import { networkCodec } from "../server/wire/network-codec.ts";
import { ClientPacket, PROTOCOL_REVISION, revisions, ServerPacket, serverPacketName } from "../server/wire/protocol.ts";
import { readTableColumns } from "../server/wire/table-columns.ts";
import { importantSettings, writeSettings } from "../server/wire/wire-settings.ts";
import type { ColumnDescription } from "../storage/columns.ts";
import { NetError, type RemoteError, RemoteFailure } from "./errors.ts";
import type { ClientTls } from "./tls.ts";

/** How a client talks to whoever runs its queries: a server, or an engine in the same process. */

export interface QueryProgress {
	readonly readRows: number;
	readonly readBytes: number;
	readonly totalRowsToRead: number;
	readonly writtenRows: number;
	readonly writtenBytes: number;
}

export type Packet =
	| { readonly kind: "data" | "totals" | "extremes" | "log" | "events"; readonly block: Block; readonly marks?: Marks | undefined }
	| { readonly kind: "progress"; readonly progress: QueryProgress }
	| { readonly kind: "rows before limit"; readonly rows: number }
	| { readonly kind: "columns"; readonly columns: readonly ColumnDescription[] }
	| { readonly kind: "exception"; readonly error: RemoteError }
	| { readonly kind: "end" };

export interface SentQuery {
	/** Without the data of an `INSERT`, which follow in blocks. */
	readonly text: string;
	readonly statement?: Statement;
	readonly id: string;
	readonly settings: Settings;
	readonly parameters: ReadonlyMap<string, string>;
	/** Set if the query is a part of one that another server runs. */
	readonly initial?: { readonly user: string; readonly queryId: string; readonly depth: number };
	/** How far the query is computed: a number of the protocol, 2 for its end. */
	readonly stage?: number;
}

export interface ServerLink {
	readonly isOpen: boolean;
	/** Version of the server, once the link is open. */
	readonly version: string;
	readonly displayName: string;
	readonly timeZone: string;
	database: string;
	open(): Promise<void>;
	/** Opens the link again if it is not open any more. */
	ready(): Promise<void>;
	close(): void;
	sendQuery(query: SentQuery): Promise<void>;
	/** Sends rows for an `INSERT`, or those of an external table. Nothing at all ends them. */
	sendBlock(block: Block | undefined, table?: string): Promise<void>;
	cancel(): void;
	receive(): Promise<Packet>;
	/** True if a packet other than logs and events is here already, which while data are sent can only be an error. */
	readonly hasAnswer: boolean;
}

export interface Address {
	readonly host: string;
	readonly port: number;
}

export interface TcpLinkOptions {
	readonly addresses: readonly Address[];
	readonly user: string;
	readonly password: string;
	readonly database: string;
	readonly quotaKey: string;
	/** Undefined compresses unless the server is on the same machine. */
	readonly isCompressed: boolean | undefined;
	/** Milliseconds to wait for a connection. */
	readonly connectTimeout: number;
	/** Milliseconds that the server may be silent while it says hello, and later on. */
	readonly handshakeTimeout?: number;
	readonly receiveTimeout?: number;
	/** Milliseconds that the server may take nothing of what is sent. */
	readonly sendTimeout?: number;
	/** Slows down blocks of rows in both directions. */
	readonly throttle?: ((bytes: number) => Promise<void>) | undefined;
	/** Encrypts the connection. */
	readonly tls?: ClientTls | undefined;
	/** Hears of addresses that do not answer while there are others. */
	readonly onFailure?: (address: Address, error: DbError) => void;
}

const CLIENT_NAME = "client";
const version = VERSION.split(".").map(Number) as [number, number, number];
const isLocal = (address: string | undefined): boolean => /^(127\.|::1$|::ffff:127\.)/.test(address ?? "");

const networkErrors: Readonly<Record<string, string>> = {
	ECONNREFUSED: "Connection refused",
	ECONNRESET: "Connection reset by peer",
	EHOSTUNREACH: "No route to host",
	ENETUNREACH: "Network is unreachable",
	EPIPE: "Broken pipe",
};

function openSocket({ host, port }: Address, timeout: number, tls: ClientTls | undefined): Promise<Socket> {
	return new Promise((done, failed) => {
		const place = { host: host.replace(/^\[(.*)\]$/, "$1"), port };
		const socket: Socket = tls ? tls.connect(place) : connect(place);
		socket.setNoDelay(true);
		const fail = (error: NodeJS.ErrnoException): void => {
			socket.destroy();
			const { code = "", errno = 0 } = "errors" in error ? ((error.errors as NodeJS.ErrnoException[])[0] ?? error) : error;
			if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
				process.stderr.write(`Cannot resolve host (${host}), error 0: Host not found.\n`);
				failed(new NetError("DNS_ERROR", `Not found address of host: ${host}`));
			} else if (code.startsWith("ERR_SSL") || code.startsWith("ERR_TLS") || /CERT|SIGNATURE/.test(code)) {
				const [, number, library, reason] = /error:(\w+):([^:]*):[^:]*:([^:]*)/.exec(error.message) ?? [];
				const message = number ? `error:${number}:${library}::${reason}` : error.message;
				failed(new NetError("NETWORK_ERROR", `SSL Exception: ${message} (${host}:${port})`));
			} else
				failed(new NetError("NETWORK_ERROR", `${networkErrors[code] ?? new SystemError(errno, error.message).message} (${host}:${port})`));
		};
		socket.once("error", fail);
		socket.setTimeout(timeout, () => {
			socket.destroy();
			const text = `Timeout: connect timed out: ${host}:${port} (${host}:${port}, connection timeout ${timeout} ms)`;
			failed(new NetError("SOCKET_TIMEOUT", text));
		});
		socket.once(tls ? "secureConnect" : "connect", async () => {
			socket.setTimeout(0);
			socket.off("error", fail);
			socket.on("error", () => socket.destroy());
			if (!tls || (await tls.trusts(socket))) return done(socket);
			socket.destroy();
			const reason = "error:0A000086:SSL routines::certificate verify failed";
			failed(new NetError("NETWORK_ERROR", `SSL Exception: ${reason} (${host}:${port})`));
		});
	});
}

/** The native protocol. */
export class TcpLink implements ServerLink {
	version = "";
	displayName = "";
	timeZone = "";
	database: string;
	readonly #options: TcpLinkOptions;
	#socket: Socket | undefined;
	#input!: ByteInput;
	#output!: ByteOutput;
	#blocks!: BlockOutput;
	#blockInput!: BlockInput;
	/** Events and logs are never compressed. */
	#plainInput!: BlockInput;
	#address: Address;
	#revision = 0;
	#compresses = false;

	constructor(options: TcpLinkOptions) {
		this.#options = options;
		this.database = options.database;
		this.#address = options.addresses[0]!;
	}

	get address(): Address {
		return this.#address;
	}

	get revision(): number {
		return this.#revision;
	}

	get isOpen(): boolean {
		return this.#socket !== undefined && this.#output.isOpen && !this.#input.isAtEnd;
	}

	async open(): Promise<void> {
		const { addresses, onFailure } = this.#options;
		for (const [i, address] of addresses.entries()) {
			try {
				await this.#openTo(address);
				return;
			} catch (error) {
				this.close();
				if (!(error instanceof DbError) || i === addresses.length - 1) throw error;
				onFailure?.(address, error);
			}
		}
	}

	/** Gives up if nothing happens on the connection for a time; 0 waits for ever. */
	async #within<Result>(timeout: number, doing: "reading from" | "writing to", work: () => Promise<Result>): Promise<Result> {
		const socket = this.#socket;
		if (timeout === 0 || !socket) return work();
		let isLate = false;
		const end = (): void => {
			isLate = true;
			socket.destroy();
		};
		socket.setTimeout(timeout, end);
		try {
			return await work();
		} catch (error) {
			throw isLate ? new NetError("SOCKET_TIMEOUT", `Timeout exceeded while ${doing} socket (${this.#description}, ${timeout} ms)`) : error;
		} finally {
			socket.setTimeout(0);
			socket.off("timeout", end);
		}
	}

	async #openTo(address: Address): Promise<void> {
		const { connectTimeout, handshakeTimeout = 0, isCompressed, tls } = this.#options;
		this.#address = address;
		const socket = await openSocket(address, connectTimeout, tls);
		this.#socket = socket;
		this.#compresses = isCompressed ?? !isLocal(socket.remoteAddress);
		this.#input = new ByteInput(socket);
		this.#output = new ByteOutput(socket);
		try {
			await this.#within(handshakeTimeout, "reading from", () => this.#greet());
		} catch (error) {
			if (error instanceof NetError && error.codeName === "SOCKET_TIMEOUT") error.addMessage(`(${this.#description})`);
			throw error;
		}
	}

	async #greet(): Promise<void> {
		const { user, password, quotaKey } = this.#options;
		const input = this.#input;
		this.#send((output) => {
			output.varUInt(ClientPacket.hello);
			output.string(`proton ${CLIENT_NAME}`);
			output.varUInt(version[0]);
			output.varUInt(version[1]);
			output.varUInt(PROTOCOL_REVISION);
			output.string(this.database);
			output.string(user);
			output.string(password);
		});
		const packet = (await input.wait(1)) ? await input.varUInt() : undefined;
		if (packet === undefined) {
			throw new NetError("ATTEMPT_TO_READ_AFTER_EOF", `Attempt to read after eof: while receiving packet from ${this.#description}`);
		}
		if (packet === ServerPacket.exception) {
			throw new RemoteFailure(await this.#readException());
		}
		if (packet !== ServerPacket.hello) {
			throw new NetError(
				"UNEXPECTED_PACKET_FROM_SERVER",
				`Unexpected packet from server ${this.#description} (expected Hello or Exception, got ${serverPacketName(packet)}): (${this.#description})`,
			);
		}
		await input.string();
		const [major, minor] = [await input.varUInt(), await input.varUInt()];
		this.#revision = Math.min(PROTOCOL_REVISION, await input.varUInt());
		const knows = (revision: number): boolean => this.#revision >= revision;
		this.timeZone = knows(revisions.timeZone) ? await input.string() : "";
		this.displayName = knows(revisions.displayName) ? await input.string() : "";
		const patch = knows(revisions.versionPatch) ? await input.varUInt() : this.#revision;
		if (knows(revisions.interserverNonce)) await input.u64();
		this.version = `${major}.${minor}.${patch}`;
		if (knows(revisions.addendum)) this.#send((output) => output.string(quotaKey));
	}

	get #description(): string {
		return `${this.#address.host}:${this.#address.port}`;
	}

	close(): void {
		this.#socket?.destroy();
		this.#socket = undefined;
	}

	#send(write: (output: ByteWriter) => void): Promise<void> | undefined {
		const output = new ByteWriter(1024);
		write(output);
		return this.#output.send(output.view());
	}

	async ready(): Promise<void> {
		for (let i = 0; i < 2; i++) {
			if (this.isOpen) {
				this.#send((output) => output.varUInt(ClientPacket.ping));
				if (await this.#input.wait(1)) {
					// An error is the answer to the next query.
					if (this.#input.peek() === ServerPacket.pong) this.#input.skip(1);
					return;
				}
			}
			await this.open();
		}
	}

	async sendQuery({ text, id, settings, parameters, initial, stage = 2 }: SentQuery): Promise<void> {
		const revision = this.#revision;
		const isCompressed = this.#compresses;
		const readOptions = { revision, settings: formatSettingsFrom(settings) };
		this.#blocks = new BlockOutput({
			...readOptions,
			codec: isCompressed ? networkCodec(settings) : undefined,
			info: { isOverflows: false, bucket: -1, marks: [0n, 0n, 0n] },
		});
		this.#blockInput = new BlockInput(this.#input, isCompressed, readOptions);
		this.#plainInput = new BlockInput(this.#input, false, readOptions);
		if (this.hasAnswer) return;
		await this.#send((output) => {
			output.varUInt(ClientPacket.query);
			output.string(id);
			writeClientInfo(output, {
				...emptyClientInfo(),
				queryKind: initial ? 2 : 1,
				...(initial && {
					initialUser: initial.user,
					initialQueryId: initial.queryId,
					initialAddress: "0.0.0.0:0",
					distributedDepth: initial.depth,
				}),
				osUser: process.env.USER ?? "",
				// Servers tell others more if they have this name.
				clientName: initial ? `proton ${CLIENT_NAME}` : CLIENT_NAME,
				version,
				revision: PROTOCOL_REVISION,
				quotaKey: this.#options.quotaKey,
			});
			writeSettings(
				output,
				Array.from(settings.changes(), ([name, value]) => ({ name, value, isImportant: importantSettings.has(name) })),
			);
			if (revision >= revisions.interserverSecret) output.string("");
			output.varUInt(stage);
			output.varUInt(isCompressed ? 1 : 0);
			output.string(text);
			if (revision >= revisions.parameters) {
				const quoted = (value: string): string => `'${value.replace(/[\\']/g, "\\$&")}'`;
				writeSettings(
					output,
					Array.from(parameters, ([name, value]) => ({ name, value: quoted(value), isCustom: true })),
				);
			}
		});
	}

	async sendBlock(block: Block | undefined, table = ""): Promise<void> {
		const bytes = this.#blocks.packet(ClientPacket.data, block ?? new Block([], 0), table);
		const { sendTimeout = 0, throttle } = this.#options;
		const sent = this.#output.send(bytes);
		if (sent) await this.#within(sendTimeout, "writing to", () => this.#drain(sent));
		await throttle?.(bytes.length);
	}

	/** Waits until the server has taken what was sent. */
	async #drain(sent: Promise<void>): Promise<void> {
		await sent;
		if (!this.#output.isOpen) throw new NetError("NETWORK_ERROR", `Broken pipe while writing to socket (${this.#description})`);
	}

	/** Sends values that the query finds under a name. */
	async sendScalar(name: string, block: Block): Promise<void> {
		await this.#output.send(this.#blocks.packet(ClientPacket.scalar, block, name));
	}

	cancel(): void {
		if (this.isOpen) this.#send((output) => output.varUInt(ClientPacket.cancel));
	}

	get hasAnswer(): boolean {
		return this.#input.available > 0 && this.#input.peek() === ServerPacket.exception;
	}

	async #readException(): Promise<RemoteError> {
		const input = this.#input;
		const code = new ByteReader(await input.take(4)).i32();
		await input.string();
		const message = await input.string();
		await input.string();
		await input.u8();
		return { code, text: `DB::Exception: Received from ${this.#description}. ${message}.` };
	}

	async receive(): Promise<Packet> {
		const { receiveTimeout = 0, throttle } = this.#options;
		const start = this.#input.position;
		let packet: Packet;
		try {
			packet = await this.#within(receiveTimeout, "reading from", () => this.#receive());
		} catch (error) {
			if (error instanceof NetError && error.codeName === "SOCKET_TIMEOUT") {
				error.addMessage(`while receiving packet from ${this.#description}`);
			}
			throw error;
		}
		if (throttle && "block" in packet) await throttle(this.#input.position - start);
		return packet;
	}

	async #receive(): Promise<Packet> {
		const input = this.#input;
		for (;;) {
			if (!(await input.wait(1))) {
				const text = `Attempt to read after eof: while receiving packet from ${this.#description}`;
				throw new DbError("ATTEMPT_TO_READ_AFTER_EOF", text);
			}
			const packet = await input.varUInt();
			switch (packet) {
				case ServerPacket.data:
				case ServerPacket.totals:
				case ServerPacket.extremes: {
					await input.string();
					const block = await this.#blockInput.read();
					const { marks } = this.#blockInput.info;
					return { kind: packet === ServerPacket.data ? "data" : packet === ServerPacket.totals ? "totals" : "extremes", block, marks };
				}
				case ServerPacket.log:
				case ServerPacket.profileEvents:
					await input.string();
					return { kind: packet === ServerPacket.log ? "log" : "events", block: await this.#plainInput.read() };
				case ServerPacket.progress: {
					const knows = (revision: number): boolean => this.#revision >= revision;
					const [readRows, readBytes, totalRowsToRead] = [await input.varUInt(), await input.varUInt(), await input.varUInt()];
					const [writtenRows, writtenBytes] = [await input.varUInt(), await input.varUInt()];
					if (knows(revisions.timeInProgress)) await input.varUInt();
					return { kind: "progress", progress: { readRows, readBytes, totalRowsToRead, writtenRows, writtenBytes } };
				}
				case ServerPacket.profileInfo: {
					for (let i = 0; i < 3; i++) await input.varUInt();
					const hasLimit = (await input.u8()) !== 0;
					const rows = await input.varUInt();
					await input.u8();
					if (hasLimit) return { kind: "rows before limit", rows };
					break;
				}
				case ServerPacket.tableColumns:
					await input.string();
					return { kind: "columns", columns: readTableColumns(await input.string()) };
				case ServerPacket.exception:
					return { kind: "exception", error: await this.#readException() };
				case ServerPacket.endOfStream:
					return { kind: "end" };
				case ServerPacket.pong:
					break;
				case ServerPacket.partUuids:
					await input.take(16 * (await input.varUInt()));
					break;
				default:
					this.close();
					throw new DbError("UNKNOWN_PACKET_FROM_SERVER", `Unknown packet ${packet} from server ${this.#description}`);
			}
		}
	}
}
