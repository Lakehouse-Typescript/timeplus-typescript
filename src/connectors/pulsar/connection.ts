import { stringToBytes } from "../../common/bstr.ts";
import { BigEndianReader } from "../big-endian.ts";
import { type Address, ConnectionError, type Host, type TlsOptions } from "../host.ts";
import { Wire } from "../wire.ts";
import { PulsarError, serverError } from "./errors.ts";
import { type Command, type CommandBody, type CommandName, type Content, commandFrame, readCommand, readContent } from "./protocol.ts";

/** A connection to one broker. */

export interface Access {
	readonly host: Host;
	/** Without it, nothing is encrypted. */
	readonly tls?: TlsOptions | undefined;
	/** Text that says who this is. */
	readonly token?: string | undefined;
}

export type LogLevel = "error" | "warning" | "information";
export type Log = (level: LogLevel, message: string) => void;

/** Hears what a broker sends to a producer or a consumer. */
export interface Listener {
	/** `content` comes with messages. */
	onCommand(command: Command, content?: Content): void;
	/** The connection is gone. */
	onEnd(error: PulsarError): void;
}

/** Commands that a broker answers with the number of the request. */
type RequestName = "subscribe" | "producer" | "closeProducer" | "closeConsumer" | "partitions" | "lookup" | "seek" | "lastMessageId";

interface Waiting {
	done(command: Command): void;
	failed(error: PulsarError): void;
}

const protocolVersion = 20;
const connectTimeout = 10_000;
const requestTimeout = 30_000;
const pingInterval = 30_000;
/** What frames have besides the message. */
const frameRoom = 10 * 1024;
export const clientVersion = "Timeplus";

export class PulsarConnection {
	readonly address: string;
	readonly #wire: Wire;
	readonly #access: Access;
	readonly #waiting = new Map<number, Waiting>();
	readonly #producers = new Map<number, Listener>();
	readonly #consumers = new Map<number, Listener>();
	#nextId = 1;
	#error: PulsarError | undefined;
	#timer: ReturnType<typeof setInterval> | undefined;
	/** Something has come since the last ping. */
	#isAlive = true;
	#connected: Waiting | undefined;
	/** The most bytes that a message may have. */
	maxMessageSize = 5 << 20;

	private constructor(wire: Wire, address: string, access: Access) {
		this.#wire = wire;
		this.address = address;
		this.#access = access;
	}

	/** `target` is the broker that a proxy at `address` connects to. */
	static async open(address: Address, access: Access, target?: string): Promise<PulsarConnection> {
		const name = `${address.host}:${address.port}`;
		let connection: PulsarConnection;
		try {
			const wire = new Wire(await access.host.connect(address, { tls: access.tls, timeout: connectTimeout }));
			connection = new PulsarConnection(wire, name, access);
		} catch (cause) {
			const reason = cause instanceof ConnectionError && cause.reason;
			const isPassing = reason === "refused" || (reason === "reset" && !access.tls);
			throw new PulsarError(isPassing ? "Retryable" : "ConnectError", `${name}: ${(cause as Error).message}`, { cause });
		}
		await connection.#greet(target);
		return connection;
	}

	get isOpen(): boolean {
		return this.#error === undefined;
	}

	get #login(): { readonly method: string; readonly data?: Uint8Array } {
		const { token, tls } = this.#access;
		if (token !== undefined) return { method: "token", data: stringToBytes(token) };
		return { method: tls?.certificate === undefined ? "none" : "tls" };
	}

	async #greet(target: string | undefined): Promise<void> {
		const { method, data } = this.#login;
		const answer = new Promise<Command>((done, failed) => {
			this.#connected = { done, failed };
		});
		this.#timer = setInterval(() => this.#ping(), pingInterval);
		const timer = setTimeout(
			() => this.#fail(new PulsarError("ConnectError", `${this.address}: The broker does not answer`)),
			connectTimeout,
		);
		void this.#listen();
		this.send("connect", {
			clientVersion,
			protocolVersion,
			authMethod: method,
			authData: data,
			proxyToBroker: target,
			features: { authRefresh: true, brokerEntryMetadata: true },
		});
		try {
			const command = await answer;
			const { maxMessageSize } = command.body as CommandBody<"connected">;
			if (maxMessageSize) this.maxMessageSize = maxMessageSize;
		} catch (error) {
			this.#fail(error);
			throw error;
		} finally {
			clearTimeout(timer);
			this.#connected = undefined;
		}
	}

	/** Sends a command that has no answer, or one that comes by itself. */
	send<Name extends CommandName>(name: Name, body: CommandBody<Name>): void {
		this.sendBytes(commandFrame(name, body));
	}

	sendBytes(frame: Uint8Array): void {
		if (this.#error) return;
		this.#wire.write(frame).catch((error) => this.#fail(error));
	}

	/** Sends a command and waits for its answer. */
	request<Name extends RequestName>(name: Name, body: CommandBody<Name>): Promise<Command> {
		if (this.#error) return Promise.reject(this.#error);
		const requestId = this.#nextId++;
		const answer = new Promise<Command>((done, failed) => {
			const timer = setTimeout(() => {
				this.#waiting.delete(requestId);
				failed(new PulsarError("TimeOut", `${this.address}: No answer to the request ${name}`));
			}, requestTimeout);
			this.#waiting.set(requestId, {
				done(command) {
					clearTimeout(timer);
					done(command);
				},
				failed(error) {
					clearTimeout(timer);
					failed(error);
				},
			});
		});
		this.send(name, { ...body, requestId });
		return answer;
	}

	listenToProducer(id: number, listener: Listener): void {
		this.#producers.set(id, listener);
	}

	listenToConsumer(id: number, listener: Listener): void {
		this.#consumers.set(id, listener);
	}

	forgetProducer(id: number): void {
		this.#producers.delete(id);
	}

	forgetConsumer(id: number): void {
		this.#consumers.delete(id);
	}

	#ping(): void {
		if (!this.#isAlive) {
			this.#fail(new PulsarError("ResultDisconnected", `${this.address}: The broker does not answer any more`));
			return;
		}
		this.#isAlive = false;
		this.send("ping", {});
	}

	async #listen(): Promise<void> {
		const wire = this.#wire;
		const most = (): number => this.maxMessageSize + frameRoom;
		try {
			while (!this.#error) {
				const size = new BigEndianReader(wire.takeNow(4) ?? (await wire.take(4))).int32();
				if (size < 4 || size > most()) throw new Error(`${this.address}: A frame of ${size} bytes`);
				const input = new BigEndianReader(wire.takeNow(size) ?? (await wire.take(size)));
				this.#isAlive = true;
				const command = readCommand(input);
				if (command) this.#visit(command, input);
			}
		} catch (error) {
			this.#fail(error);
		}
	}

	#answer(requestId: number | undefined, command: Command, error?: PulsarError): void {
		const waiting = this.#waiting.get(requestId ?? -1);
		if (!waiting) return;
		this.#waiting.delete(requestId!);
		if (error) waiting.failed(error);
		else waiting.done(command);
	}

	#visit(command: Command, input: BigEndianReader): void {
		const { name, body } = command;
		switch (name) {
			case "message":
				this.#consumers.get(body.consumerId!)?.onCommand(command, readContent(input));
				return;
			case "closeConsumer":
			case "endOfTopic":
				this.#consumers.get(body.consumerId!)?.onCommand(command);
				return;
			case "sendReceipt":
			case "sendError":
			case "closeProducer":
				this.#producers.get(body.producerId!)?.onCommand(command);
				return;
			case "success":
			case "producerSuccess":
			case "lastMessageIdAnswer":
				this.#answer(body.requestId, command);
				return;
			case "partitionsAnswer":
				this.#answer(body.requestId, command, body.response === 1 ? serverError(body.error, body.message) : undefined);
				return;
			case "lookupAnswer":
				this.#answer(body.requestId, command, body.response === 2 ? serverError(body.error, body.message) : undefined);
				return;
			case "error": {
				const error = serverError(body.error, body.message);
				// The answer to the greeting has no number. The C++ client only tells its log what is wrong with a login.
				if (this.#connected) this.#connected.failed(new PulsarError("ConnectError", `${this.address}: ${error.message}`));
				else this.#answer(body.requestId, command, error);
				return;
			}
			case "connected":
				this.#connected?.done(command);
				return;
			case "ping":
				this.send("pong", {});
				return;
			case "authChallenge": {
				const { method, data = new Uint8Array() } = this.#login;
				this.send("authResponse", { clientVersion, protocolVersion, response: { method, data } });
				return;
			}
		}
	}

	#fail(cause: unknown): void {
		if (this.#error) return;
		const error =
			cause instanceof PulsarError
				? cause
				: new PulsarError("ResultDisconnected", `${this.address}: ${(cause as Error).message}`, { cause });
		this.#error = error;
		clearInterval(this.#timer);
		this.#wire.close();
		this.#connected?.failed(error);
		for (const { failed } of this.#waiting.values()) failed(error);
		this.#waiting.clear();
		const listeners = [...this.#producers.values(), ...this.#consumers.values()];
		this.#producers.clear();
		this.#consumers.clear();
		for (const listener of listeners) listener.onEnd(error);
	}

	close(): void {
		this.#fail(new PulsarError("AlreadyClosed"));
	}
}
