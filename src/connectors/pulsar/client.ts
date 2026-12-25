import type { Address } from "../host.ts";
import { Backoff, sleep, within } from "../timing.ts";
import { type Access, clientVersion, type Log, PulsarConnection } from "./connection.ts";
import { PulsarError, type PulsarResult } from "./errors.ts";
import { parseServiceUrl, partitionName, type ServiceUrl, topicName, topicPath } from "./names.ts";
import { type ProducerOptions, PulsarProducer } from "./producer.ts";
import type { CommandBody } from "./protocol.ts";
import { PulsarReader, type ReaderOptions } from "./reader.ts";

export interface PulsarOptions extends Access {
	readonly url: string;
	readonly log: Log;
}

/** The broker that has a topic. */
interface Place {
	readonly address: Address;
	/** The broker is behind a proxy and has this address there. */
	readonly target?: string;
}

const mostRedirects = 20;

/** Milliseconds that a client tries to do something. */
export const patience = 30_000;

const showAddress = ({ host, port }: Address): string => `${host}:${port}`;

/** What it means if a web server cannot be reached. */
const failures: Readonly<Record<string, PulsarResult>> = {
	ECONNREFUSED: "Retryable",
	ENOTFOUND: "ConnectError",
	EAI_AGAIN: "ConnectError",
};

/** Talks to the brokers of a cluster. */
export class PulsarClient {
	readonly #options: PulsarOptions;
	readonly #service: ServiceUrl;
	readonly #connections = new Map<string, Promise<PulsarConnection>>();
	readonly #users = new Set<{ close(): unknown }>();
	#next = 0;
	#nextUser = 1;
	#isClosed = false;

	/** Throws if the address makes no sense. */
	constructor(options: PulsarOptions) {
		this.#options = options;
		this.#service = parseServiceUrl(options.url);
	}

	get isClosed(): boolean {
		return this.#isClosed;
	}

	/** A number for a producer or a consumer, of which a connection can have many. */
	newId(): number {
		return this.#nextUser++;
	}

	/** Tries something for a while. */
	async insist<Value>(work: () => Promise<Value>, limit = patience): Promise<Value> {
		const end = Date.now() + limit;
		const backoff = new Backoff(100, limit * 2);
		for (;;) {
			if (this.#isClosed) throw new PulsarError("AlreadyClosed");
			try {
				return await within(work(), Math.max(end - Date.now(), 1), () => new PulsarError("TimeOut"));
			} catch (error) {
				if (!(error instanceof PulsarError) || !error.isPassing) throw error;
				const rest = end - Date.now();
				if (rest <= 0) throw new PulsarError("TimeOut", error.message, { cause: error });
				await sleep(Math.min(backoff.next(), rest));
			}
		}
	}

	#connect({ address, target }: Place): Promise<PulsarConnection> {
		if (this.#isClosed) return Promise.reject(new PulsarError("AlreadyClosed"));
		const key = `${target ?? ""} ${showAddress(address)}`;
		const forget = (error: Error): void => {
			this.#connections.delete(key);
			if (!this.#isClosed) this.#options.log("error", `Failed to connect: ${error.message}`);
		};
		const open = (): Promise<PulsarConnection> => {
			const opening = PulsarConnection.open(address, this.#options, target);
			this.#connections.set(key, opening);
			opening.then((connection) => this.#isClosed && connection.close(), forget);
			return opening;
		};
		const known = this.#connections.get(key);
		return known ? known.then((connection) => (connection.isOpen ? connection : open())) : open();
	}

	#nextAddress(): Address {
		const { addresses } = this.#service;
		return addresses[this.#next++ % addresses.length]!;
	}

	async #fetch(path: string): Promise<Record<string, unknown>> {
		const { host, tls, token } = this.#options;
		const { usesTls } = this.#service;
		const get = tls ? host.fetchWith(tls) : fetch;
		const headers: Record<string, string> = { "User-Agent": clientVersion };
		if (token !== undefined) headers.Authorization = `Bearer ${token}`;
		const url = `${usesTls ? "https" : "http"}://${showAddress(this.#nextAddress())}/${path}`;
		let response: Response;
		try {
			response = await get(url, { headers, signal: AbortSignal.timeout(patience) });
		} catch (error) {
			const { cause, name } = error as { cause?: { code?: string }; name?: string };
			if (name === "TimeoutError") throw new PulsarError("TimeOut");
			throw new PulsarError(failures[cause?.code ?? ""] ?? "LookupError", (error as Error).message, { cause: error });
		}
		if (!response.ok) throw new PulsarError("ConnectError", `${url}: ${response.status} ${await response.text()}`);
		return (await response.json()) as Record<string, unknown>;
	}

	/** Names of the partitions of a topic. A topic without partitions has its own name only. */
	async partitionsOf(name: string): Promise<string[]> {
		const topic = topicName(name);
		const count = await this.insist(async () => {
			if (this.#service.usesHttp) {
				const { path, isOld } = topicPath(topic);
				return Number((await this.#fetch(`admin/${isOld ? "" : "v2/"}${path}/partitions?checkAllowAutoCreation=true`)).partitions ?? 0);
			}
			const connection = await this.#connect({ address: this.#nextAddress() });
			const { body } = await connection.request("partitions", { topic });
			return (body as CommandBody<"partitionsAnswer">).partitions ?? 0;
		});
		return count > 0 ? Array.from({ length: count }, (_, i) => partitionName(topic, i)) : [topic];
	}

	#placeOf(url: string | undefined): Address {
		if (!url) throw new PulsarError("LookupError", "The broker does not say where the topic is");
		return parseServiceUrl(url).addresses[0]!;
	}

	/** Asks which broker has a topic. */
	async #find(topic: string): Promise<Place> {
		const { usesHttp, usesTls } = this.#service;
		if (usesHttp) {
			const { path, isOld } = topicPath(topic);
			const answer = await this.#fetch(`lookup/v2/${isOld ? "destination" : "topic"}/${path}`);
			return { address: this.#placeOf((usesTls ? (answer.brokerUrlTls ?? answer.brokerUrlSsl) : answer.brokerUrl) as string) };
		}
		let address = this.#nextAddress();
		let authoritative = false;
		for (let redirects = 0; redirects <= mostRedirects; redirects++) {
			const connection = await this.#connect({ address });
			const answer = (await connection.request("lookup", { topic, authoritative })).body as CommandBody<"lookupAnswer">;
			const found = this.#placeOf(usesTls ? answer.tlsUrl : answer.url);
			if (answer.response === 1) return answer.usesProxy ? { address, target: showAddress(found) } : { address: found };
			address = found;
			authoritative = answer.authoritative ?? false;
		}
		throw new PulsarError("TooManyLookupRequestException");
	}

	/** A connection to the broker that has a topic. */
	async connectionFor(topic: string): Promise<PulsarConnection> {
		return this.#connect(await this.#find(topic));
	}

	async reader(options: ReaderOptions): Promise<PulsarReader> {
		const reader = new PulsarReader(this, options, this.#options.log);
		this.#users.add(reader);
		reader.whenClosed.then(() => this.#users.delete(reader));
		try {
			await reader.open();
		} catch (error) {
			reader.close();
			throw error;
		}
		return reader;
	}

	async producer(options: ProducerOptions): Promise<PulsarProducer> {
		const producer = new PulsarProducer(this, options, this.#options.log);
		this.#users.add(producer);
		producer.whenClosed.then(() => this.#users.delete(producer));
		try {
			await producer.open();
		} catch (error) {
			await producer.close();
			throw error;
		}
		return producer;
	}

	close(): void {
		if (this.#isClosed) return;
		for (const user of this.#users) void user.close();
		this.#isClosed = true;
		for (const connection of this.#connections.values()) connection.then((open) => open.close()).catch(() => {});
		this.#connections.clear();
	}
}
