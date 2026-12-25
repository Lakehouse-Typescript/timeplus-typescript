import { stringToBytes } from "../../common/bstr.ts";
import { type Address, ConnectionError, type Host, type TlsOptions } from "../host.ts";
import { type ScramDigest, ScramLogin } from "../scram.ts";
import { Wire } from "../wire.ts";
import type { KafkaConfig } from "./config.ts";
import { errorCode, KafkaError } from "./errors.ts";
import { type ApiName, apis, Reader, readApiVersions, readSasl, readSaslHandshake, writeRequest, writeSasl } from "./protocol.ts";

/** A connection to one broker. */

export interface BrokerOptions {
	readonly host: Host;
	readonly config: KafkaConfig;
	/** Gives a token for `OAUTHBEARER`. */
	readonly token?: (() => Promise<string>) | undefined;
	readonly log: (level: "error" | "warning" | "information" | "debug", message: string) => void;
}

type Body = Parameters<typeof writeRequest>[4];

interface Waiting {
	done(answer: Reader): void;
	failed(error: unknown): void;
}

const secureProtocols = { ssl: 1, saslPlain: 2, saslSsl: 3 } as const;

/** What the properties say about encryption; nothing if there is none. */
export function tlsOf(config: KafkaConfig, host: Host): TlsOptions | undefined {
	const protocol = config.number("security.protocol");
	if (protocol !== secureProtocols.ssl && protocol !== secureProtocols.saslSsl) return undefined;
	const text = (name: string): string | undefined => {
		const pem = config.string(`ssl.${name}.pem`);
		if (pem) return pem;
		const path = config.string(`ssl.${name}.location`);
		return path && path !== "probe" ? new TextDecoder().decode(host.files.read(path)) : undefined;
	};
	return {
		ca: text("ca"),
		certificate: text("certificate"),
		key: text("key"),
		keyPassword: config.string("ssl.key.password") || undefined,
		verifies: config.bool("enable.ssl.certificate.verification"),
		checksName: config.number("ssl.endpoint.identification.algorithm") !== 0,
	};
}

const mechanisms: ReadonlySet<string> = new Set(["PLAIN", "SCRAM-SHA-1", "SCRAM-SHA-256", "SCRAM-SHA-512", "OAUTHBEARER"]);

/** What is wrong with the properties for logging in and for encryption, in the words of librdkafka. */
export function accessProblem(config: KafkaConfig, host: Host): string | undefined {
	const protocol = config.number("security.protocol");
	if (protocol === secureProtocols.saslPlain || protocol === secureProtocols.saslSsl) {
		const mechanism = config.string("sasl.mechanisms");
		if (mechanism === "GSSAPI") {
			return 'Invalid sasl.kerberos.kinit.cmd value: Property not available: "sasl.kerberos.keytab"';
		}
		if (!mechanisms.has(mechanism)) {
			return mechanism.startsWith("SCRAM-SHA-")
				? `Unsupported hash function: ${mechanism} (try SCRAM-SHA-512)`
				: `Unsupported SASL mechanism: ${mechanism}`;
		}
		const isNamed = config.string("sasl.username") !== "" && config.string("sasl.password") !== "";
		if (mechanism !== "OAUTHBEARER" && !isNamed) return "sasl.username and sasl.password must be set";
	}
	try {
		const { ca } = tlsOf(config, host) ?? {};
		if (ca === undefined || ca.includes("-----BEGIN")) return undefined;
		return "ssl.ca.location failed: error:05800088:x509 certificate routines::no certificate or crl found";
	} catch {
		return "ssl.ca.location failed: error:05880020:x509 certificate routines::BIO lib";
	}
}

export class BrokerConnection {
	readonly address: Address;
	readonly #wire: Wire;
	readonly #client: string;
	readonly #waiting = new Map<number, Waiting>();
	#versions: ReadonlyMap<number, readonly [number, number]> = new Map();
	#nextId = 1;
	#error: KafkaError | undefined;
	/** Done, with the reason, when the connection has ended. */
	readonly whenClosed: Promise<KafkaError>;
	readonly #closed: (error: KafkaError) => void;

	private constructor(wire: Wire, address: Address, client: string) {
		let closed!: (error: KafkaError) => void;
		this.whenClosed = new Promise((done) => {
			closed = done;
		});
		this.#closed = closed;
		this.#wire = wire;
		this.address = address;
		this.#client = client;
	}

	/** Connects and logs in. */
	static async open(address: Address, options: BrokerOptions, timeout: number): Promise<BrokerConnection> {
		const { host, config, log } = options;
		const name = `${address.host}:${address.port}`;
		let connection: BrokerConnection;
		try {
			const wire = new Wire(await host.connect(address, { tls: tlsOf(config, host), timeout }));
			connection = new BrokerConnection(wire, address, config.string("client.id"));
		} catch (cause) {
			const isTls = cause instanceof ConnectionError && cause.reason === "tls";
			throw new KafkaError(isTls ? "_SSL" : "_TRANSPORT", `${name}: Connect failed: ${(cause as Error).message}`, { cause });
		}
		connection.#listen();
		try {
			const { error, versions } = readApiVersions(await connection.request("apiVersions", () => {}, timeout));
			if (error !== 0) throw new KafkaError(error);
			connection.#versions = versions;
			if (config.number("security.protocol") >= secureProtocols.saslPlain) await connection.#logIn(options, timeout);
		} catch (error) {
			connection.close();
			log("error", `${name}: ${(error as Error).message}`);
			throw error;
		}
		return connection;
	}

	get isOpen(): boolean {
		return this.#error === undefined;
	}

	/** The newest version of a request that both sides know. */
	version(api: ApiName): number {
		const { key, newest } = apis[api];
		const [least, most] = this.#versions.get(key) ?? [0, 0];
		if (least > newest) throw new KafkaError("_UNSUPPORTED_FEATURE");
		return Math.min(newest, most);
	}

	/** Sends a request and waits for its answer. `answers` is false if there will be none. */
	async request(api: ApiName, body: Body, timeout: number): Promise<Reader> {
		if (this.#error) throw this.#error;
		const id = this.#nextId++;
		const answer = new Promise<Reader>((done, failed) => {
			const timer = setTimeout(() => {
				this.#fail(new KafkaError("_TIMED_OUT", `${this.address.host}:${this.address.port}: ${api} request timed out after ${timeout} ms`));
			}, timeout);
			this.#waiting.set(id, {
				done(reader) {
					clearTimeout(timer);
					done(reader);
				},
				failed(error) {
					clearTimeout(timer);
					failed(error);
				},
			});
		});
		this.#send(writeRequest(api, this.version(api), id, this.#client, body));
		return answer;
	}

	/** Sends a request that a broker does not answer. */
	tell(api: ApiName, body: Body): void {
		if (this.#error) throw this.#error;
		this.#send(writeRequest(api, this.version(api), this.#nextId++, this.#client, body));
	}

	#send(bytes: Uint8Array): void {
		this.#wire.write(bytes).catch((error) => this.#fail(error));
	}

	async #listen(): Promise<void> {
		try {
			while (!this.#error) {
				const size = new Reader(await this.#wire.take(4)).int32();
				const answer = new Reader(await this.#wire.take(size));
				const id = answer.int32();
				const waiting = this.#waiting.get(id);
				this.#waiting.delete(id);
				waiting?.done(answer);
			}
		} catch (error) {
			this.#fail(error);
		}
	}

	#fail(cause: unknown): void {
		if (this.#error) return;
		const error = cause instanceof KafkaError ? cause : new KafkaError("_TRANSPORT", (cause as Error).message, { cause });
		this.#error = error;
		this.#wire.close();
		for (const { failed } of this.#waiting.values()) failed(error);
		this.#waiting.clear();
		this.#closed(error);
	}

	close(): void {
		this.#fail(new KafkaError("_DESTROY"));
	}

	async #logIn({ config, token }: BrokerOptions, timeout: number): Promise<void> {
		const mechanism = config.string("sasl.mechanisms");
		const { error, mechanisms } = readSaslHandshake(await this.request("saslHandshake", (output) => output.name(mechanism), timeout));
		if (error !== 0) {
			const reason = error === errorCode("UNSUPPORTED_SASL_MECHANISM") ? `broker's supported mechanisms: ${mechanisms.join(",")}` : "";
			throw new KafkaError("_AUTHENTICATION", `SASL ${mechanism} mechanism handshake failed: ${new KafkaError(error).message}: ${reason}`);
		}
		const step = async (text: string): Promise<string> => {
			const answer = readSasl(await this.request("saslAuthenticate", writeSasl(stringToBytes(text)), timeout));
			if (answer.error !== 0) {
				throw new KafkaError("_AUTHENTICATION", `SASL authentication error: ${answer.message ?? new KafkaError(answer.error).message}`);
			}
			return answer.answer;
		};
		const [user, password] = [config.string("sasl.username"), config.string("sasl.password")];
		switch (mechanism) {
			case "PLAIN":
				await step(`\0${user}\0${password}`);
				return;
			case "SCRAM-SHA-1":
			case "SCRAM-SHA-256":
			case "SCRAM-SHA-512": {
				const login = new ScramLogin(mechanism.slice("SCRAM-".length) as ScramDigest, user, password);
				const proof = await login.answer(await step(login.first));
				login.check(await step(proof));
				return;
			}
			case "OAUTHBEARER": {
				const given = await token?.().catch((error: Error) => {
					throw new KafkaError("_AUTHENTICATION", `Failed to acquire SASL OAUTHBEARER token: ${error.message}`);
				});
				await step(`n,,\x01auth=Bearer ${given ?? ""}\x01\x01`);
				return;
			}
			default:
				throw new KafkaError("_AUTHENTICATION", `Unsupported SASL mechanism: ${mechanism}`);
		}
	}
}
