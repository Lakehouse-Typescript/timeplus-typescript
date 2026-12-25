import { bytesToString, decodeUtf8, stringToBytes } from "../../common/bstr.ts";
import { ByteWriter } from "../../common/bytes.ts";
import { digest, md5 } from "../../common/hash/digest.ts";
import { VERSION } from "../../common/version.ts";
import { type Address, ConnectionError, type Host, type TlsOptions } from "../host.ts";
import { ScramLogin } from "../scram.ts";
import { within } from "../timing.ts";
import { Wire } from "../wire.ts";
import { type Bson, BsonError, BsonValue, BsonWriter, type Document, kinds, readDocument, viewOf } from "./bson.ts";
import { MongoError } from "./errors.ts";
import type { MongoUri } from "./uri.ts";

/** A connection to one server of MongoDB. */

/** Numbers of the kinds of messages. */
const codes = { reply: 1, query: 2004, message: 2013 } as const;
/** No answer will come. */
const moreToCome = 2;
const headSize = 16;
const mostBytes = 48_000_000;

/** What a server says about itself. */
export interface ServerFacts {
	readonly kind: "alone" | "router" | "primary" | "secondary" | "balancer" | "other";
	/** Of the replica set. */
	readonly setName: string | undefined;
	/** All servers of the replica set that it knows. */
	readonly members: readonly string[];
	readonly tags: Document;
	/** When it got the last write, in milliseconds since 1970. */
	readonly lastWrite: number;
	/** Sessions are possible. */
	readonly hasSessions: boolean;
	readonly mostDocuments: number;
	readonly mostBytes: number;
	/** Ways to log in as the user. */
	readonly mechanisms: readonly string[];
}

/** An answer: its document, and where that is, to read the rows in it. */
export interface Answer {
	readonly bytes: Uint8Array;
	readonly view: DataView;
	/** Where the document begins. */
	readonly start: number;
}

export type Command = { readonly [name: string]: Bson | undefined };

const asNumber = (value: Bson | undefined, other: number): number =>
	typeof value === "number" || typeof value === "bigint" ? Number(value) : other;
const asText = (value: Bson | undefined): string | undefined => (typeof value === "string" ? value : undefined);
const asList = (value: Bson | undefined): readonly string[] =>
	Array.isArray(value) ? value.filter((one: Bson): one is string => typeof one === "string") : [];
export const asDocument = (value: Bson | undefined): Document =>
	typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof BsonValue) ? (value as Document) : {};

/** The error in an answer, if the command has failed. */
export function errorIn(answer: Document): MongoError | undefined {
	if (asNumber(answer.ok, 1) !== 0 || answer.ok === false) return undefined;
	const message = asText(answer.errmsg) ?? asText(answer.$err) ?? "Unknown command error";
	return new MongoError("server", message, { code: asNumber(answer.code, 8), labels: asList(answer.errorLabels) });
}

function factsOf(answer: Document, isBalanced: boolean): ServerFacts {
	const setName = asText(answer.setName);
	const kindOf = (): ServerFacts["kind"] => {
		if (isBalanced) return "balancer";
		if (answer.msg === "isdbgrid") return "router";
		if (answer.isreplicaset === true) return "other";
		if (setName === undefined) return "alone";
		if (answer.hidden === true) return "other";
		if (answer.ismaster === true || answer.isWritablePrimary === true) return "primary";
		return answer.secondary === true ? "secondary" : "other";
	};
	return {
		kind: kindOf(),
		setName,
		members: [answer.hosts, answer.passives, answer.arbiters].flatMap(asList),
		tags: asDocument(answer.tags),
		lastWrite: asNumber(asDocument(answer.lastWrite).lastWriteDate, 0),
		hasSessions: answer.logicalSessionTimeoutMinutes !== undefined && answer.logicalSessionTimeoutMinutes !== null,
		mostDocuments: asNumber(answer.maxWriteBatchSize, 1000),
		mostBytes: asNumber(answer.maxMessageSizeBytes, mostBytes),
		mechanisms: asList(answer.saslSupportedMechs),
	};
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export const labelOf = ({ host, port }: Address): string => (host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`);

/** Certificates and keys that the options of the address name. */
function tlsOptionsOf(uri: MongoUri, host: Host): TlsOptions | undefined {
	if (!uri.isSecure) return undefined;
	const text = (path: string | undefined): string | undefined =>
		path === undefined ? undefined : new TextDecoder().decode(host.files.read(host.fullPath(decodeUtf8(path))));
	const own = text(uri.text("tlscertificatekeyfile"));
	const isLoose = uri.flag("tlsinsecure") ?? false;
	const verifies = !isLoose && !uri.flag("tlsallowinvalidcertificates");
	return {
		ca: text(uri.text("tlscafile")),
		certificate: own,
		key: own,
		keyPassword: uri.text("tlscertificatekeyfilepassword"),
		verifies,
		checksName: verifies && !uri.flag("tlsallowinvalidhostnames"),
	};
}

/** Ways to log in that Proton does not have either. */
const missingMechanisms: Readonly<Record<string, string>> = {
	GSSAPI: 'The "GSSAPI" authentication mechanism requires libmongoc built with ENABLE_SASL',
	"MONGODB-AWS": "AWS auth not supported, configure libmongoc with ENABLE_MONGODB_AWS_AUTH=ON",
	"MONGODB-CR": "Invalid reply from getnonce",
};

export class MongoConnection {
	readonly address: Address;
	readonly #uri: MongoUri;
	readonly #wire: Wire;
	readonly #timeout: number;
	#facts!: ServerFacts;
	#nextId = 1;
	isOpen = true;

	private constructor(address: Address, uri: MongoUri, wire: Wire, timeout: number) {
		this.address = address;
		this.#uri = uri;
		this.#wire = wire;
		this.#timeout = timeout;
	}

	/** Asks a server what it is. Nobody is logged in after that. */
	static async open(host: Host, address: Address, uri: MongoUri): Promise<MongoConnection> {
		const connectTimeout = uri.number("connecttimeoutms") || 10_000;
		const name = labelOf(address);
		const failed = (reason: string, cause: unknown): MongoError =>
			new MongoError("server", `${reason} calling hello on '${name}'`, { cause });
		const unknown = (cause?: unknown): MongoError => new MongoError("server", `Failed to resolve '${address.host}'`, { cause });
		const isSocket = address.port === 0;
		if (address.host.startsWith("/") && !isSocket) throw unknown();
		let wire: Wire;
		try {
			wire = new Wire(await host.connect(address, { timeout: connectTimeout, tls: tlsOptionsOf(uri, host) }));
		} catch (error) {
			if (isSocket) {
				const reason = error instanceof ConnectionError && error.reason === "refused" ? "Connection refused" : "No such file or directory";
				throw new MongoError("server", `Failed to connect to UNIX domain socket: ${reason}`, { cause: error });
			}
			if (!(error instanceof ConnectionError)) throw failed("connection error", error);
			if (error.reason === "unknown host") throw unknown(error);
			if (error.reason === "refused") throw failed("connection refused", error);
			// With TLS, the server itself was there.
			throw failed(error.reason === "timeout" ? `${uri.isSecure ? "socket" : "connection"} timeout` : "connection error", error);
		}
		const connection = new MongoConnection(address, uri, wire, uri.number("sockettimeoutms") || 300_000);
		try {
			await within(connection.#greet(), connectTimeout, () => new ConnectionError("timeout", "No answer"));
		} catch (error) {
			connection.close();
			if (error instanceof MongoError && !error.isLost) throw error;
			throw failed(error instanceof ConnectionError && error.reason === "timeout" ? "socket timeout" : "connection error", error);
		}
		return connection;
	}

	get facts(): ServerFacts {
		return this.#facts;
	}

	get #source(): string {
		const { database } = this.#uri;
		return this.#uri.text("authsource") ?? (database === "" ? "admin" : database);
	}

	/** Old servers understand only the old kind of message, and new ones still know it for this. */
	async #greet(): Promise<void> {
		const uri = this.#uri;
		const appName = uri.text("appname");
		const isBalanced = uri.flag("loadbalanced") ?? false;
		const asksForMechanisms = uri.user !== undefined && uri.text("authmechanism") === undefined;
		const hello: Command = {
			[isBalanced ? "hello" : "isMaster"]: 1,
			helloOk: true,
			client: {
				...(appName !== undefined && { application: { name: appName } }),
				driver: { name: "timeplus", version: VERSION },
				os: { type: "unknown" },
			},
			compression: [],
			...(isBalanced && { loadBalanced: true }),
			...(asksForMechanisms && { saslSupportedMechs: `${this.#source}.${uri.user}` }),
		};
		if (isBalanced) await this.#send({ ...hello, $db: "admin" });
		else {
			const message = new BsonWriter(512);
			this.#begin(message, codes.query);
			message.i32(4);
			message.text("admin.$cmd\0");
			message.i32(0);
			message.i32(-1);
			message.document(hello);
			await this.#write(message);
		}
		const { bytes, view, start } = await this.#receive();
		const answer = readDocument(bytes, view, start);
		const error = errorIn(answer);
		if (error) throw error;
		if (isBalanced && !(answer.serviceId instanceof BsonValue)) {
			const message = "Driver attempted to initialize in load balancing mode, but the server does not support this mode.";
			throw new MongoError("server", message);
		}
		this.#facts = factsOf(answer, isBalanced);
	}

	#begin(message: BsonWriter, code: number): void {
		message.i32(0);
		message.i32(this.#nextId++);
		message.i32(0);
		message.i32(code);
	}

	async #write(message: BsonWriter): Promise<void> {
		message.setLength(0, message.length);
		await this.#wire.write(message.view());
	}

	/** `documents` go behind the command, under a name of their own. */
	async #send(command: Command, documents?: { readonly name: string; readonly bytes: Uint8Array }, isLast = false): Promise<void> {
		const message = new BsonWriter(1024 + (documents?.bytes.length ?? 0));
		this.#begin(message, codes.message);
		message.i32(isLast ? moreToCome : 0);
		message.u8(0);
		message.document(command);
		if (documents) {
			message.u8(1);
			message.i32(documents.name.length + 5 + documents.bytes.length);
			message.text(`${documents.name}\0`);
			message.append(documents.bytes);
		}
		await this.#write(message);
	}

	async #receive(): Promise<Answer> {
		const head = viewOf(await this.#wire.take(headSize));
		const length = head.getInt32(0, true) - headSize;
		const code = head.getInt32(12, true);
		const isOld = code === codes.reply;
		if (length < 5 || (!isOld && code !== codes.message)) throw new BsonError("The answer is no message of MongoDB");
		const bytes = await this.#wire.take(length);
		const view = viewOf(bytes);
		// An old answer has some numbers, a new one flags and the kind of what follows.
		return { bytes, view, start: isOld ? 20 : 5 };
	}

	#lose(error: unknown, name: string, database: string): MongoError {
		this.close();
		const reason = "Failed to read 4 bytes: socket error or timeout";
		const message = `Failed to send "${name}" command with database "${database}": ${reason}`;
		return new MongoError("server", message, { isLost: true, cause: error });
	}

	/** Sends a command. Whether the server likes it is in the answer. */
	async send(command: Command, documents?: { readonly name: string; readonly bytes: Uint8Array }): Promise<Answer> {
		try {
			await this.#send(command, documents);
			return await within(this.#receive(), this.#timeout, () => new ConnectionError("timeout", "No answer"));
		} catch (error) {
			throw this.#lose(error, Object.keys(command)[0]!, String(command.$db));
		}
	}

	/** Sends a command that the server does not answer. */
	async tell(command: Command, documents?: { readonly name: string; readonly bytes: Uint8Array }): Promise<void> {
		try {
			await this.#send(command, documents, true);
		} catch (error) {
			throw this.#lose(error, Object.keys(command)[0]!, String(command.$db));
		}
	}

	/** Sends a command and throws if the server refuses it. */
	async ask(command: Command): Promise<Document> {
		const { bytes, view, start } = await this.send(command);
		const answer = readDocument(bytes, view, start);
		const error = errorIn(answer);
		if (error) throw error;
		return answer;
	}

	async logIn(): Promise<void> {
		const uri = this.#uri;
		const given = uri.text("authmechanism");
		if (uri.user === undefined && given === undefined) return;
		const mechanism = given?.toUpperCase() ?? (this.#facts.mechanisms.includes("SCRAM-SHA-256") ? "SCRAM-SHA-256" : "SCRAM-SHA-1");
		const { user = "", password = "" } = uri;
		switch (mechanism) {
			case "SCRAM-SHA-1":
				return this.#talk(
					mechanism,
					new ScramLogin("SHA-1", decodeUtf8(user), hex(digest(md5, stringToBytes(`${user}:mongo:${password}`)))),
				);
			case "SCRAM-SHA-256":
				return this.#talk(mechanism, new ScramLogin("SHA-256", decodeUtf8(user), password));
			case "PLAIN": {
				const payload = binary(`\0${user}\0${password}`);
				await this.ask({ saslStart: 1, mechanism, payload, autoAuthorize: 1, $db: uri.text("authsource") ?? "$external" });
				return;
			}
			case "MONGODB-X509":
				if (uri.user === undefined) throw new MongoError("server", "cannot determine username for X-509 authentication.");
				await this.ask({ authenticate: 1, mechanism, user: uri.user, $db: "$external" });
				return;
			default:
				throw new MongoError("server", missingMechanisms[mechanism] ?? `Unknown authentication mechanism "${given}".`);
		}
	}

	async #talk(mechanism: string, login: ScramLogin): Promise<void> {
		const $db = this.#source;
		const invalid = (cause?: unknown): MongoError =>
			new MongoError("server", "Received invalid SCRAM reply from MongoDB server.", { cause });
		let conversationId: Bson = 1;
		let isOver = false;
		const step = async (command: Command, text: string): Promise<string> => {
			const answer = await this.ask({ ...command, payload: binary(text), $db });
			const { payload } = answer;
			if (!(payload instanceof BsonValue) || payload.kind !== kinds.binary) throw invalid();
			conversationId = answer.conversationId ?? 1;
			isOver = answer.done === true;
			return bytesToString(payload.bytes, 5);
		};
		const options = { skipEmptyExchange: true };
		const challenge = await step({ saslStart: 1, mechanism, autoAuthorize: 1, options }, login.first);
		const proof = await login.answer(challenge).catch((error) => {
			throw invalid(error);
		});
		const final = await step({ saslContinue: 1, conversationId }, proof);
		try {
			login.check(final);
		} catch (error) {
			throw invalid(error);
		}
		if (!isOver) await step({ saslContinue: 1, conversationId }, "");
	}

	close(): void {
		this.isOpen = false;
		this.#wire.close();
	}
}

export function binary(bytes: string | Uint8Array, kind = 0): BsonValue {
	const output = new ByteWriter();
	output.i32(bytes.length);
	output.u8(kind);
	if (typeof bytes === "string") output.text(bytes);
	else output.append(bytes);
	return new BsonValue(kinds.binary, output.view());
}
