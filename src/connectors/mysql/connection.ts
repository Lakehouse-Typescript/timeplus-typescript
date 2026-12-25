import { ByteWriter } from "../../common/bytes.ts";
import { ConnectionError, type Host } from "../host.ts";
import type { Poolable } from "../pool.ts";
import { within } from "../timing.ts";
import { Wire } from "../wire.ts";
import {
	type ColumnInfo,
	capabilities,
	type Greeting,
	marks,
	PacketReader,
	readColumn,
	readError,
	readGreeting,
	writeLogin,
	writeLoginStart,
} from "./packets.ts";
import { cachedAnswer, encryptedAnswer, nativeAnswer, plainAnswer } from "./passwords.ts";

/** A connection to MySQL or MariaDB. Texts are byte strings. */

export interface MySqlOptions {
	readonly host: string;
	readonly port: number;
	readonly user: string;
	readonly password: string;
	/** May be empty. */
	readonly database: string;
	/** Path of the socket of a server on this machine. It counts if there is no host, or if that is `localhost`. */
	readonly socket?: string;
	/** Milliseconds. */
	readonly connectTimeout: number;
	/** Milliseconds that the server may be silent. */
	readonly timeout: number;
}

/** Numbers of errors that come from this side. */
export const clientErrors = { noConnection: 2002, unknownHost: 2005, gone: 2006, lost: 2013, plugin: 2059, tls: 2026 } as const;

export class MySqlError extends Error {
	readonly code: number;
	/** There was a connection when it happened. */
	readonly isConnected: boolean;

	constructor(code: number, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "MySqlError";
		this.code = code;
		this.isConnected = code !== clientErrors.noConnection && code !== clientErrors.unknownHost;
	}

	/** The connection is gone, which another one may not be. */
	get isLost(): boolean {
		return this.code === clientErrors.gone || this.code === clientErrors.lost;
	}
}

const commands = { quit: 1, query: 3, ping: 14 } as const;
const longestPiece = 0xffffff;

const usualSocket = "/tmp/mysql.sock";

/** The path of the socket, if the server is reached by one. */
const socketOf = ({ host, socket }: MySqlOptions): string | undefined =>
	host === "" || (host === "localhost" && socket) ? socket || usualSocket : undefined;

/** Numbers of the errors that open a socket gives. */
const socketErrors: Readonly<Record<string, number>> = { EACCES: 13, ECONNREFUSED: 111 };

function connectError(error: unknown, options: MySqlOptions): MySqlError {
	const { host } = options;
	if (!(error instanceof ConnectionError)) return new MySqlError(clientErrors.noConnection, (error as Error).message, { cause: error });
	if (error.reason === "unknown host") {
		return new MySqlError(clientErrors.unknownHost, `Unknown MySQL server host '${host}' (-2)`, { cause: error });
	}
	if (error.reason === "tls") return new MySqlError(clientErrors.tls, `SSL connection error: ${error.message}`, { cause: error });
	const socket = socketOf(options);
	if (socket !== undefined) {
		const number = socketErrors[(error.cause as { code?: string } | undefined)?.code ?? ""] ?? 2;
		const message = `Can't connect to local MySQL server through socket '${socket}' (${number})`;
		return new MySqlError(clientErrors.noConnection, message, { cause: error });
	}
	const number = error.reason === "timeout" ? 110 : 115;
	return new MySqlError(clientErrors.noConnection, `Can't connect to MySQL server on '${host}' (${number})`, { cause: error });
}

export class MySqlConnection implements Poolable {
	readonly options: MySqlOptions;
	readonly #wire: Wire;
	#sequence = 0;
	#isOpen = true;
	/** The rows of the last query have not all been read. */
	#isBusy = false;

	private constructor(wire: Wire, options: MySqlOptions) {
		this.#wire = wire;
		this.options = options;
	}

	static async open(host: Host, options: MySqlOptions): Promise<MySqlConnection> {
		const { connectTimeout } = options;
		const socket = socketOf(options);
		const address = socket === undefined ? { host: options.host, port: options.port } : { host: host.fullPath(socket), port: 0 };
		let wire: Wire;
		try {
			wire = new Wire(await host.connect(address, { timeout: connectTimeout }));
		} catch (error) {
			throw connectError(error, options);
		}
		const connection = new MySqlConnection(wire, options);
		try {
			const late = (): Error => new MySqlError(clientErrors.lost, "Lost connection to server at 'handshake: reading initial packet'");
			await within(connection.#logIn(), connectTimeout, late);
			await connection.execute("SET NAMES utf8mb4");
			return connection;
		} catch (error) {
			connection.close();
			throw error instanceof MySqlError ? error : connectError(error, options);
		}
	}

	get isOpen(): boolean {
		return this.#isOpen;
	}

	/** Nothing is underway, so that a query can be sent. */
	get isFree(): boolean {
		return this.#isOpen && !this.#isBusy;
	}

	close(): void {
		if (!this.#isOpen) return;
		if (!this.#isBusy) this.#send((output) => output.u8(commands.quit), 0).catch(() => {});
		this.#isOpen = false;
		this.#wire.close();
	}

	#send(write: (output: ByteWriter) => void, sequence = this.#sequence + 1): Promise<void> {
		const output = new ByteWriter(1024);
		output.u32(0);
		write(output);
		const body = output.length - 4;
		this.#sequence = sequence & 0xff;
		if (body < longestPiece) {
			output.bytes.set([body, body >> 8, body >> 16, this.#sequence]);
			return this.#wire.write(output.view());
		}
		return this.#sendPieces(output.view().subarray(4));
	}

	/** A piece that has the greatest length means that another one follows, even if that is empty. */
	async #sendPieces(body: Uint8Array): Promise<void> {
		for (let at = 0; at <= body.length; at += longestPiece) {
			const piece = body.subarray(at, at + longestPiece);
			const { length } = piece;
			await this.#wire.write(Uint8Array.of(length, length >> 8, length >> 16, this.#sequence));
			await this.#wire.write(piece);
			this.#sequence = (this.#sequence + 1) & 0xff;
		}
	}

	async #take(length: number): Promise<Uint8Array> {
		try {
			return await within(this.#wire.take(length), this.options.timeout, () => new Error("Timeout"));
		} catch (cause) {
			this.#isOpen = false;
			this.#wire.close();
			throw new MySqlError(clientErrors.lost, "Lost connection to server during query", { cause });
		}
	}

	/** The next packet if it is here already. */
	#receiveNow(): Uint8Array | Promise<Uint8Array> {
		const head = this.#wire.takeNow(4);
		if (!head) return this.#receive();
		const length = head[0]! | (head[1]! << 8) | (head[2]! << 16);
		this.#sequence = head[3]!;
		const body = length < longestPiece ? this.#wire.takeNow(length) : undefined;
		return body ?? this.#receiveBody(length);
	}

	async #receive(): Promise<Uint8Array> {
		const head = await this.#take(4);
		this.#sequence = head[3]!;
		return this.#receiveBody(head[0]! | (head[1]! << 8) | (head[2]! << 16));
	}

	async #receiveBody(first: number): Promise<Uint8Array> {
		const body = await this.#take(first);
		if (first < longestPiece) return body;
		const whole = new ByteWriter(first * 2);
		whole.append(body);
		for (let length = first; length === longestPiece; ) {
			const head = await this.#take(4);
			this.#sequence = head[3]!;
			length = head[0]! | (head[1]! << 8) | (head[2]! << 16);
			whole.append(await this.#take(length));
		}
		return whole.view();
	}

	#fail(packet: Uint8Array): never {
		const { code, message } = readError(packet);
		throw new MySqlError(code, message);
	}

	async #logIn(): Promise<void> {
		const { user, password, database } = this.options;
		const packet = await this.#receive();
		if (packet[0] === marks.error) this.#fail(packet);
		const greeting = readGreeting(packet);
		const wanted =
			capabilities.longPassword |
			capabilities.foundRows |
			capabilities.longFlag |
			capabilities.protocol41 |
			capabilities.transactions |
			capabilities.secureConnection |
			capabilities.multiResults |
			capabilities.pluginAuth |
			(database === "" ? 0 : capabilities.connectWithDatabase);
		const isSecure = (greeting.capabilities & capabilities.tls) !== 0;
		const flags = isSecure ? wanted | capabilities.tls : wanted;
		if (isSecure) {
			await this.#send((output) => writeLoginStart(output, flags));
			await this.#wire.startTls({ verifies: false }, this.options.connectTimeout);
		}
		const plugin = plugins[greeting.plugin] ? greeting.plugin : "mysql_native_password";
		const answer = plugins[plugin]!(password, greeting.salt, isSecure);
		await this.#send((output) => writeLogin(output, { capabilities: flags, user, answer, database, plugin }));
		await this.#finishLogin({ ...greeting, plugin }, isSecure);
	}

	/** The server may want another plugin, or the password itself. */
	async #finishLogin({ salt: firstSalt, plugin: firstPlugin }: Pick<Greeting, "salt" | "plugin">, isSecure: boolean): Promise<void> {
		const { password } = this.options;
		let [salt, plugin] = [firstSalt, firstPlugin];
		for (;;) {
			const packet = await this.#receive();
			switch (packet[0]) {
				case marks.ok:
					return;
				case marks.end: {
					const input = new PacketReader(packet, 1);
					plugin = input.atEnd ? "mysql_old_password" : input.textUntilZero();
					salt = input.text(input.remaining).slice(0, 20);
					const answer = plugins[plugin]?.(password, salt, isSecure);
					if (!answer) throw new MySqlError(clientErrors.plugin, `Plugin ${plugin} could not be loaded: not found`);
					await this.#send((output) => output.append(answer));
					break;
				}
				case marks.moreData:
					// 3 means that the server knows the password already, and 4 that it needs all of it.
					if (packet.length === 2 && packet[1] === 3) break;
					if (packet.length === 2 && packet[1] === 4) {
						if (isSecure) await this.#send((output) => output.append(plainAnswer(password)));
						else await this.#send((output) => output.u8(plugin === "sha256_password" ? 1 : 2));
					} else {
						const answer = await encryptedAnswer(password, salt, new PacketReader(packet, 1).text(packet.length - 1));
						await this.#send((output) => output.append(answer));
					}
					break;
				default:
					this.#fail(packet);
			}
		}
	}

	/** Sends a statement and gives the first packet of the answer. */
	async #ask(text: string): Promise<Uint8Array> {
		if (!this.#isOpen) throw new MySqlError(clientErrors.gone, "Server has gone away");
		this.#isBusy = true;
		try {
			await this.#send((output) => {
				output.u8(commands.query);
				output.text(text);
			}, 0);
		} catch (cause) {
			this.#isOpen = false;
			throw new MySqlError(clientErrors.gone, "Server has gone away", { cause });
		}
		const packet = await this.#receive();
		if (packet[0] === marks.error) {
			this.#isBusy = false;
			this.#fail(packet);
		}
		return packet;
	}

	/** Runs a statement that gives no rows. */
	async execute(text: string): Promise<void> {
		await this.#ask(text);
		this.#isBusy = false;
	}

	/** Runs a query. All rows have to be read before the next one, or the connection closed. */
	async query(text: string): Promise<MySqlRows> {
		const count = new PacketReader(await this.#ask(text)).length();
		const columns: ColumnInfo[] = [];
		while (columns.length < count) columns.push(readColumn(await this.#receive()));
		if (count > 0) await this.#receive();
		else this.#isBusy = false;
		return { columns, next: () => this.#nextRow() };
	}

	#nextRow(): Uint8Array | undefined | Promise<Uint8Array | undefined> {
		if (!this.#isBusy) return undefined;
		const packet = this.#receiveNow();
		return packet instanceof Promise ? packet.then((late) => this.#rowOf(late)) : this.#rowOf(packet);
	}

	#rowOf(packet: Uint8Array): Uint8Array | undefined {
		const isError = packet[0] === marks.error;
		if (!isError && !(packet[0] === marks.end && packet.length < 9)) return packet;
		this.#isBusy = false;
		if (isError) this.#fail(packet);
		return undefined;
	}

	/** Whether the server still answers. */
	async ping(): Promise<boolean> {
		if (!this.isFree) return false;
		this.#isBusy = true;
		try {
			await this.#send((output) => output.u8(commands.ping), 0);
			const isAlive = (await this.#receive())[0] === marks.ok;
			this.#isBusy = false;
			return isAlive;
		} catch {
			this.close();
			return false;
		}
	}
}

/** The rows of a query. Each is a packet with the texts of the values, to be read with {@link PacketReader.length}. */
export interface MySqlRows {
	readonly columns: readonly ColumnInfo[];
	next(): Uint8Array | undefined | Promise<Uint8Array | undefined>;
}

/** What the plugins on this side make of a password. */
const plugins: Readonly<Record<string, (password: string, salt: string, isSecure: boolean) => Uint8Array>> = {
	mysql_native_password: nativeAnswer,
	caching_sha2_password: cachedAnswer,
	// Without encryption it asks for the key of the server first.
	sha256_password: (password, _salt, isSecure) => (isSecure || password === "" ? plainAnswer(password) : Uint8Array.of(1)),
};
