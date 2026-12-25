import type { Socket } from "node:net";
import { ByteWriter } from "../../common/bytes.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { VERSION } from "../../common/version.ts";
import { type ClientInfo, QueryContext, type Session } from "../../interpreter/context.ts";
import { executeQuery } from "../../interpreter/execute.ts";
import { parseStatements } from "../../parser/index.ts";
import type { ServerCore } from "../core.ts";
import { errorClass, errorMessage } from "../error-text.ts";
import { formatOf, writeRows } from "../run-rows.ts";
import type { TlsGate } from "../tls.ts";
import { ByteInput, endOfInput } from "../wire/byte-input.ts";
import { ByteOutput } from "../wire/byte-output.ts";

/** Numbers that stand where a client otherwise says which version of the protocol it speaks. */
const requestCodes = { cancel: 80877102, tls: 80877103, gssapi: 80877104 } as const;

/** Commands that the answer to a query can name. The first one whose name is anywhere in the text of the query counts. */
const commands = ["BEGIN", "COMMIT", "INSERT", "DELETE", "UPDATE", "SELECT", "MOVE", "FETCH", "COPY"];

/** The tag that ends the answer to a query. The number of rows is never told. */
function commandTag(query: string): string {
	const text = query.toUpperCase();
	const command = commands.find((name) => text.includes(name)) ?? "SELECT";
	return command === "INSERT" ? "INSERT 0 0" : `${command} 0`;
}

/** Drivers send these on their own. They are answered and nothing is done. */
const isFromDriver = (query: string): boolean =>
	query === "BEGIN" || query === "COMMIT" || query.includes("SET extra_float_digits") || query.includes("SET application_name");

function bigEndian(bytes: Uint8Array): number {
	return new DataView(bytes.buffer, bytes.byteOffset, 4).getInt32(0);
}

/** One client that speaks the protocol of PostgreSQL. Only simple queries are known, and the first one that fails ends the connection. */
export class PostgresConnection {
	readonly #core: ServerCore;
	#socket: Socket;
	readonly #id: number;
	#input: ByteInput;
	#output: ByteOutput;
	readonly #gate: TlsGate | undefined;
	#session!: Session;

	/** `gate` encrypts the connection if the client asks for that; without it the client is told that this is not possible. */
	constructor(core: ServerCore, socket: Socket, id: number, gate?: TlsGate) {
		this.#core = core;
		this.#socket = socket;
		this.#id = id;
		this.#input = new ByteInput(socket);
		this.#output = new ByteOutput(socket);
		this.#gate = gate;
	}

	#log(level: "error" | "debug", message: string): void {
		this.#core.engine.log(level, "PostgreSQLHandler", message);
	}

	/** Answers the client until it goes away. */
	async run(): Promise<void> {
		try {
			if (!(await this.#start())) return;
			do {
				this.#send("Z", (body) => body.text("I"));
			} while (!this.#core.isStopping && (await this.#input.wait(1)) && (await this.#core.answering(this.#answer())));
		} catch (error) {
			const known = toDbError(error);
			if (known.codeName !== "ATTEMPT_TO_READ_AFTER_EOF") this.#log("error", known.display());
		} finally {
			this.#output.end();
		}
	}

	/** Sends a message: its letter, its length and its body. */
	#send(type: string, write?: (body: ByteWriter) => void): Promise<void> | undefined {
		const message = new ByteWriter(64);
		message.text(type);
		message.u32(0);
		write?.(message);
		const bytes = message.view();
		new DataView(bytes.buffer, bytes.byteOffset).setInt32(1, bytes.length - 1);
		return this.#output.send(bytes);
	}

	#sendError(state: string, message: string): void {
		this.#send("E", (body) => body.text(`SERROR\0C${state}\0M${message}\0\0`));
	}

	async #i32(): Promise<number> {
		return bigEndian(await this.#input.take(4));
	}

	/** The body of a message, without the zero byte at the end of a text. */
	async #body(): Promise<string> {
		const bytes = await this.#input.take(Math.max((await this.#i32()) - 4, 0));
		return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString("latin1").split("\0", 1)[0]!;
	}

	/** Goes through all that comes before the first query. Returns false if there will be none. */
	async #start(): Promise<boolean> {
		let [size, code] = [await this.#i32(), await this.#i32()];
		if (code === requestCodes.tls || code === requestCodes.gssapi) {
			if (code === requestCodes.tls && this.#gate) await this.#encrypt(this.#gate);
			else this.#output.send(Buffer.from("N"));
			[size, code] = [await this.#i32(), await this.#i32()];
		}
		if (code === requestCodes.cancel) {
			// Clients are told only the key of the connection, but queries have keys of their own, so there is nothing to stop.
			this.#log("debug", "Client issued request canceling");
			return false;
		}
		const parameters = await this.#readParameters(size - 8);
		this.#session = await this.#logIn(parameters.get("user") ?? "");
		this.#send("R", (body) => body.u32(0));
		this.#setUp(parameters);
		this.#tellParameters(parameters);
		this.#send("K", (body) => {
			body.append(Buffer.from(Uint32Array.of(this.#id).buffer).swap32());
			body.u32(0);
		});
		return true;
	}

	async #encrypt(gate: TlsGate): Promise<void> {
		// What came before there was a key could be from somebody in between.
		if (this.#input.available > 0) throw new DbError("NETWORK_ERROR", "Received unencrypted data after the request for encryption");
		this.#output.send(Buffer.from("S"));
		const plain = this.#socket;
		this.#socket = await new Promise<Socket>((enter, fail) => {
			plain.once("close", () => fail(endOfInput()));
			gate.take(plain, enter);
		});
		this.#input = new ByteInput(this.#socket);
		this.#output = new ByteOutput(this.#socket);
	}

	async #readParameters(size: number): Promise<ReadonlyMap<string, string>> {
		const parameters = new Map<string, string>();
		if (size <= 0) return parameters;
		const parts = Buffer.from(await this.#input.take(size))
			.toString("latin1")
			.split("\0");
		for (let i = 0; i + 1 < parts.length && parts[i] !== ""; i += 2)
			if (!parameters.has(parts[i]!)) parameters.set(parts[i]!, parts[i + 1]!);
		return parameters;
	}

	async #logIn(user: string): Promise<Session> {
		const { remoteAddress = "", remotePort = 0 } = this.#socket;
		const client: ClientInfo = { interface: "postgres", address: remoteAddress, port: remotePort };
		const { access } = this.#core.engine;
		const method = access?.authenticationOf(user)?.type;
		let password = "";
		if (method === "plaintext_password") {
			this.#send("R", (body) => body.append(Uint8Array.of(0, 0, 0, 3)));
			const type = await this.#input.u8();
			if (type !== 0x70) {
				const reason = `Client sent wrong message or closed the connection. Message byte was ${type}.`;
				throw new DbError("UNEXPECTED_PACKET_FROM_CLIENT", reason);
			}
			password = await this.#body();
		} else if (method !== undefined && method !== "no_password") {
			this.#sendError("0A000", "Authentication method is not supported");
			throw new DbError("NOT_IMPLEMENTED", `Authentication type ${method} is not supported.`);
		}
		try {
			return await this.#core.logIn(user, { kind: "password", password }, client);
		} catch (error) {
			if (method !== undefined) this.#sendError("28P01", "Invalid user or password");
			throw error;
		}
	}

	/** Chooses the database, and whether streams are read as tables, which is the normal thing here. */
	#setUp(parameters: ReadonlyMap<string, string>): void {
		const isLive = parameters.get("options")?.includes("query_mode=streaming") ?? false;
		const database = parameters.get("database") ?? "";
		try {
			if (database !== "") {
				this.#core.engine.catalog.getDatabase(database);
				this.#session.currentDatabase = database;
			}
			this.#session.settings.set("query_mode", isLive ? "streaming" : "table");
		} catch (error) {
			this.#sendError("XX000", toDbError(error).message);
			throw error;
		}
	}

	#tellParameters(parameters: ReadonlyMap<string, string>): void {
		const application = parameters.get("application_name");
		const told: [name: string, value: string][] = [
			...(application === undefined ? [] : [["application_name", application] as [string, string]]),
			["client_encoding", parameters.get("client_encoding") ?? "UTF8"],
			["server_version", VERSION],
			["server_encoding", "UTF8"],
			["DateStyle", "ISO"],
		];
		for (const [name, value] of told) this.#send("S", (body) => body.text(`${name}\0${value}\0`));
	}

	/** Answers one message. Returns false if the connection has to end. */
	async #answer(): Promise<boolean> {
		const type = String.fromCharCode(await this.#input.u8());
		if (type === "X") {
			this.#log("debug", "Client closed the connection");
			return false;
		}
		if (type === "Q") {
			await this.#runQueries(await this.#body());
			return true;
		}
		this.#sendError("0A000", "PBDSHC".includes(type) ? "proton doesn't support extended query mechanism" : "Command is not supported");
		await this.#body();
		return true;
	}

	async #runQueries(text: string): Promise<void> {
		if (/^\s*$/.test(text)) {
			this.#send("I");
			return;
		}
		if (isFromDriver(text)) {
			this.#send("C", (body) => body.text(`${commandTag(text)}\0`));
			return;
		}
		try {
			const { settings } = this.#session;
			const statements = parseStatements(text, {
				maxSize: settings.number("max_query_size"),
				maxDepth: settings.number("max_parser_depth"),
			});
			for (const { begin, end } of statements) await this.#run(text.slice(begin, end));
		} catch (error) {
			const known = toDbError(error);
			this.#sendError("2F000", `Query execution failed.\n${errorClass(known)}: ${errorMessage(known)}`);
			throw known;
		}
	}

	async #run(query: string): Promise<void> {
		const key = Math.floor(Math.random() * 2 ** 31);
		const context = new QueryContext(this.#session, { queryId: `postgres:${this.#id}:${key}` });
		const stop = (): void => context.abort.abort(new DbError("ABORTED", "Client has dropped the connection, cancel the query."));
		this.#socket.on("close", stop);
		try {
			const result = await executeQuery(query, context);
			await result.insert?.finish();
			await writeRows(result, context, formatOf(result, context, "PostgreSQLWire"), (bytes) => this.#output.send(bytes));
			await this.#send("C", (body) => body.text(`${commandTag(query)}\0`));
		} finally {
			this.#socket.off("close", stop);
		}
	}
}
