import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { digest, md5 } from "../../common/hash/digest.ts";
import { BigEndianReader } from "../big-endian.ts";
import type { Host } from "../host.ts";
import type { Poolable } from "../pool.ts";
import { ScramLogin } from "../scram.ts";
import { within } from "../timing.ts";
import { Wire } from "../wire.ts";
import { connectError, errorFrom, failedConnection, lostConnection, PostgresError } from "./errors.ts";
import { from, logins, MessageWriter, readFields } from "./messages.ts";

/** A connection to PostgreSQL. Texts are byte strings. */

export interface PostgresOptions {
	readonly host: string;
	readonly port: number;
	readonly user: string;
	readonly password: string;
	readonly database: string;
	/** Milliseconds until a new connection counts as failed. */
	readonly connectTimeout: number;
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const md5Hex = (text: string): string => hex(digest(md5, stringToBytes(text)));

interface Message {
	readonly kind: number;
	readonly body: Uint8Array;
}

type Row = readonly (string | null)[];

/** Rows of `COPY … TO STDOUT`, each as a line of text. */
export interface CopiedRows {
	next(): Uint8Array | undefined | Promise<Uint8Array | undefined>;
}

/** `COPY … FROM STDIN` while it runs. */
export interface CopyTarget {
	/** Lines of text. */
	write(rows: Uint8Array): Promise<void>;
	finish(): Promise<void>;
}

export class PostgresConnection implements Poolable {
	readonly options: PostgresOptions;
	readonly #host: Host;
	readonly #wire: Wire;
	#isOpen = true;
	#isBusy = true;
	#process = 0;
	#secret = 0;
	#query = "";

	private constructor(host: Host, wire: Wire, options: PostgresOptions) {
		this.#host = host;
		this.#wire = wire;
		this.options = options;
	}

	/** Encrypts if the server can do that, but does without it if that fails. */
	static async open(host: Host, options: PostgresOptions): Promise<PostgresConnection> {
		try {
			return await PostgresConnection.#open(host, options, true);
		} catch (error) {
			if (!(error instanceof Refusal)) throw error;
			if (!error.wasSecure) throw error.reason;
			try {
				return await PostgresConnection.#open(host, options, false);
			} catch (second) {
				throw second instanceof Refusal ? new PostgresError(second.reason.state, error.reason.message + second.reason.message) : second;
			}
		}
	}

	static async #open(host: Host, options: PostgresOptions, encrypts: boolean): Promise<PostgresConnection> {
		const { host: name, port, connectTimeout } = options;
		let wire: Wire;
		try {
			wire = new Wire(await host.connect({ host: name, port }, { timeout: connectTimeout }));
		} catch (error) {
			throw connectError(error, name, port);
		}
		const connection = new PostgresConnection(host, wire, options);
		let isSecure = false;
		const start = async (): Promise<void> => {
			if (encrypts) {
				await wire.write(new MessageWriter().tlsRequest().view());
				isSecure = (await wire.take(1))[0] === 0x53;
				if (isSecure) await wire.startTls({ verifies: false }, connectTimeout);
			}
			await connection.#logIn();
		};
		try {
			await within(start(), connectTimeout, () => new PostgresError("", "timeout expired\n"));
			return connection;
		} catch (error) {
			connection.close();
			const reason = error instanceof PostgresError ? failedConnection(name, port, error.message, error) : connectError(error, name, port);
			throw new Refusal(reason, isSecure);
		}
	}

	get isFree(): boolean {
		return this.#isOpen && !this.#isBusy;
	}

	get isOpen(): boolean {
		return this.#isOpen;
	}

	close(): void {
		if (!this.#isOpen) return;
		this.#isOpen = false;
		if (!this.#isBusy) this.#wire.write(new MessageWriter().begin("X").end().view()).catch(() => {});
		this.#wire.close();
	}

	#lose(cause: unknown): PostgresError {
		this.#isOpen = false;
		this.#wire.close();
		return lostConnection(cause);
	}

	async #send(messages: MessageWriter): Promise<void> {
		if (!this.#isOpen) throw lostConnection();
		this.#isBusy = true;
		try {
			await this.#wire.write(messages.view());
		} catch (error) {
			throw this.#lose(error);
		}
	}

	/** The next message without waiting, if all of it has come. */
	#receiveNow(): Message | undefined {
		const head = this.#wire.peek(5);
		if (!head) return undefined;
		const length = (head[1]! << 24) | (head[2]! << 16) | (head[3]! << 8) | head[4]!;
		const all = this.#wire.takeNow(length + 1);
		return all && { kind: all[0]!, body: all.subarray(5) };
	}

	/** The next message that is not about something else. */
	async #receive(): Promise<Message> {
		for (;;) {
			let message = this.#receiveNow();
			if (!message) {
				try {
					const head = new BigEndianReader(await this.#wire.take(5));
					message = { kind: head.u8(), body: await this.#wire.take(head.int32() - 4) };
				} catch (error) {
					throw this.#lose(error);
				}
			}
			if (!isAside(message.kind)) return message;
		}
	}

	#errorOf({ body }: Message): PostgresError {
		return errorFrom(readFields(new BigEndianReader(body)), this.#query);
	}

	async #logIn(): Promise<void> {
		const { user, password, database } = this.options;
		const reply = (text: string): Promise<void> => {
			if (password === "") throw new PostgresError("", "fe_sendauth: no password supplied\n");
			return this.#send(new MessageWriter().simple("p", text));
		};
		await this.#send(new MessageWriter().startup({ user, database, client_encoding: "UTF8" }));
		let scram: ScramLogin | undefined;
		for (;;) {
			const message = await this.#receive();
			const input = new BigEndianReader(message.body);
			if (message.kind === from.error) throw this.#errorOf(message);
			if (message.kind === from.keys) [this.#process, this.#secret] = [input.int32(), input.int32()];
			if (message.kind === from.ready) break;
			if (message.kind !== from.authentication) continue;
			const wanted = input.int32();
			const rest = (): string => input.text(input.remaining);
			switch (wanted) {
				case logins.ok:
					break;
				case logins.password:
					await reply(password);
					break;
				case logins.md5:
					await reply(`md5${md5Hex(md5Hex(password + user) + rest())}`);
					break;
				case logins.sasl: {
					if (!rest().split("\0").includes("SCRAM-SHA-256"))
						throw new PostgresError("", "none of the server's SASL methods is supported\n");
					if (password === "") throw new PostgresError("", "fe_sendauth: no password supplied\n");
					scram = new ScramLogin("SHA-256", "", password);
					const answer = new MessageWriter().begin("p").zeroText("SCRAM-SHA-256");
					answer.int32(scram.first.length);
					answer.text(scram.first);
					await this.#send(answer.end());
					break;
				}
				case logins.saslNext: {
					const answer = new MessageWriter().begin("p");
					answer.text(await scram!.answer(rest()));
					await this.#send(answer.end());
					break;
				}
				case logins.saslLast:
					scram!.check(rest());
					break;
				default:
					throw new PostgresError("", `authentication method ${wanted} not supported\n`);
			}
		}
		this.#isBusy = false;
	}

	/** Reads up to the point where the server waits for the next query. Throws the first error on the way. */
	async #finish(first?: PostgresError): Promise<void> {
		let error = first;
		for (;;) {
			const message = await this.#receive();
			if (message.kind === from.ready) break;
			if (message.kind === from.error) error ??= this.#errorOf(message);
		}
		this.#isBusy = false;
		if (error) throw error;
	}

	/** Runs statements and gives the rows of all of them. */
	async execute(query: string): Promise<Row[]> {
		this.#query = query;
		await this.#send(new MessageWriter().simple("Q", query));
		const rows: Row[] = [];
		for (;;) {
			const message = await this.#receive();
			if (message.kind === from.row) rows.push(readRow(message.body));
			else if (message.kind === from.error) await this.#finish(this.#errorOf(message));
			else if (message.kind === from.ready) break;
		}
		this.#isBusy = false;
		return rows;
	}

	/** Waits until a `COPY` begins. */
	async #startCopy(query: string, kind: number): Promise<void> {
		this.#query = query;
		await this.#send(new MessageWriter().simple("Q", query));
		for (;;) {
			const message = await this.#receive();
			if (message.kind === kind) return;
			if (message.kind === from.error) await this.#finish(this.#errorOf(message));
			if (message.kind === from.ready) {
				this.#isBusy = false;
				throw new PostgresError("", "The query was no COPY\n");
			}
		}
	}

	/** Runs `COPY … TO STDOUT`. All rows have to be read before the next query, or the connection closed. */
	async copyOut(query: string): Promise<CopiedRows> {
		await this.#startCopy(query, from.copyOut);
		let isOver = false;
		const end = async (message: Message): Promise<undefined> => {
			isOver = true;
			await this.#finish(message.kind === from.error ? this.#errorOf(message) : undefined);
			return undefined;
		};
		const late = async (): Promise<Uint8Array | undefined> => {
			const message = await this.#receive();
			return message.kind === from.copyData ? message.body : end(message);
		};
		return {
			next: () => {
				if (isOver) return undefined;
				const message = this.#receiveNow();
				if (message?.kind === from.copyData) return message.body;
				if (!message || isAside(message.kind)) return late();
				return end(message);
			},
		};
	}

	/** Runs `COPY … FROM STDIN`. */
	async copyIn(query: string): Promise<CopyTarget> {
		await this.#startCopy(query, from.copyIn);
		return {
			write: async (rows) => {
				const message = new MessageWriter().begin("d");
				message.append(rows);
				await this.#send(message.end());
			},
			finish: async () => {
				await this.#send(new MessageWriter().begin("c").end());
				await this.#finish();
			},
		};
	}

	/** Prepares a statement under a name. */
	async prepare(name: string, query: string): Promise<void> {
		this.#query = query;
		const messages = new MessageWriter().begin("P").zeroText(name).zeroText(query);
		messages.i16(0);
		await this.#send(messages.end().begin("S").end());
		await this.#finish();
	}

	/** Runs a prepared statement once for each row. */
	async runPrepared(name: string, rows: readonly Row[]): Promise<void> {
		const messages = new MessageWriter();
		for (const row of rows) messages.run(name, row);
		await this.#send(messages.begin("S").end());
		await this.#finish();
	}

	/** Asks the server to stop the query that is underway, over a connection of its own. */
	async cancel(): Promise<void> {
		const { host, port, connectTimeout } = this.options;
		const connection = await this.#host.connect({ host, port }, { timeout: connectTimeout });
		await connection.write(new MessageWriter().cancelRequest(this.#process, this.#secret).view());
		await connection.read().catch(() => {});
		connection.close();
	}

	async ping(): Promise<boolean> {
		if (!this.isFree) return false;
		try {
			await this.#send(new MessageWriter().begin("S").end());
			await this.#finish();
			return true;
		} catch {
			this.close();
			return false;
		}
	}
}

/** Why a server did not let us in, and whether the connection was encrypted. */
class Refusal extends Error {
	readonly reason: PostgresError;
	readonly wasSecure: boolean;

	constructor(reason: PostgresError, wasSecure: boolean) {
		super(reason.message);
		this.reason = reason;
		this.wasSecure = wasSecure;
	}
}

/** Messages that can come at any time and that nobody waits for. */
const isAside = (kind: number): boolean => kind === from.notice || kind === from.parameter || kind === from.notification;

function readRow(body: Uint8Array): Row {
	const input = new BigEndianReader(body);
	return Array.from({ length: input.i16() }, () => {
		const length = input.int32();
		return length < 0 ? null : bytesToString(input.take(length));
	});
}
