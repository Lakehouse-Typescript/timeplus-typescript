import { type Address, parseAddresses } from "../host.ts";
import { Backoff, sleep, within } from "../timing.ts";
import { BrokerConnection, type BrokerOptions } from "./broker.ts";
import { KafkaConsumer } from "./consumer.ts";
import { KafkaError, passingErrors, staleErrors } from "./errors.ts";
import { KafkaProducer } from "./producer.ts";
import {
	type ApiName,
	type ClusterFacts,
	EARLIEST,
	LATEST,
	type OffsetQuery,
	type PartitionFacts,
	type Reader,
	readListOffsets,
	readMetadata,
	writeListOffsets,
	writeMetadata,
} from "./protocol.ts";

/** A client for reading and writing topics of Kafka, or of whatever speaks its protocol. */

export interface TopicFacts {
	readonly error: number;
	readonly partitions: readonly PartitionFacts[];
}

type Body = Parameters<BrokerConnection["request"]>[1];

/** What a connection is for. Answers come in order, so that nothing else can go along with fetches, which wait for messages. */
export type Purpose = "ask" | "fetch" | "produce";

const timedOut = (): KafkaError => new KafkaError("_TIMED_OUT");

interface Slot {
	connection?: Promise<BrokerConnection>;
	readonly backoff: Backoff;
	/** Not before this time. */
	notBefore: number;
	error?: unknown;
}

/** How often a request is sent once more if the connection breaks before its answer is there. */
const mostRetries = 2;

export class KafkaClient {
	readonly options: BrokerOptions;
	readonly #first: readonly Address[];
	readonly #brokers = new Map<number, Address>();
	readonly #slots = new Map<string, Slot>();
	readonly #topics = new Map<string, TopicFacts>();
	#isClosed = false;

	constructor(options: BrokerOptions) {
		this.options = options;
		const addresses = parseAddresses(options.config.string("metadata.broker.list"), 9092);
		// Not all clients start with the same broker.
		const start = Math.floor(Math.random() * addresses.length);
		this.#first = [...addresses.slice(start), ...addresses.slice(0, start)];
	}

	get isClosed(): boolean {
		return this.#isClosed;
	}

	/** Number of the broker that has the partition, as far as it is known; -1 if not. */
	leader(topic: string, partition: number): number {
		return this.#topics.get(topic)?.partitions.find((facts) => facts.partition === partition)?.leader ?? -1;
	}

	/** A connection to a broker for one purpose, with a new one in place of one that has failed. */
	connection(broker: number | Address, purpose: Purpose, timeout?: number): Promise<BrokerConnection> {
		if (this.#isClosed) return Promise.reject(new KafkaError("_DESTROY"));
		const address = typeof broker === "number" ? this.#brokers.get(broker) : broker;
		if (!address) return Promise.reject(new KafkaError("_UNKNOWN_BROKER"));
		const { config } = this.options;
		const key = `${purpose} ${address.host}:${address.port}`;
		let slot = this.#slots.get(key);
		if (!slot) {
			slot = { backoff: new Backoff(config.number("reconnect.backoff.ms"), config.number("reconnect.backoff.max.ms")), notBefore: 0 };
			this.#slots.set(key, slot);
		}
		slot.connection ??= this.#open(slot, address, timeout);
		return slot.connection;
	}

	async #open(slot: Slot, address: Address, timeout?: number): Promise<BrokerConnection> {
		const wait = slot.notBefore - Date.now();
		if (wait > 0) await sleep(wait);
		if (this.#isClosed) throw new KafkaError("_DESTROY");
		const { config, log } = this.options;
		const forget = (error: unknown): void => {
			delete slot.connection;
			slot.error = error;
			slot.notBefore = Date.now() + slot.backoff.next();
		};
		try {
			const most = config.number("socket.connection.setup.timeout.ms");
			const connection = await BrokerConnection.open(address, this.options, Math.min(most, timeout ?? most));
			if (this.#isClosed) {
				connection.close();
				throw new KafkaError("_DESTROY");
			}
			slot.backoff.reset();
			connection.whenClosed.then(forget);
			return connection;
		} catch (error) {
			forget(error);
			if (!this.#isClosed) log("warning", (error as Error).message);
			throw error;
		}
	}

	/** Asks one broker after the other until one answers. */
	async ask(api: ApiName, body: Body, timeout: number): Promise<{ readonly answer: Reader; readonly version: number }> {
		const end = Date.now() + timeout;
		let lost = 0;
		for (;;) {
			const known = [...this.#brokers.values()];
			for (const address of [...known, ...this.#first]) {
				const rest = end - Date.now();
				if (rest <= 0) break;
				let isOpen = false;
				try {
					const connection = await within(this.connection(address, "ask", rest), rest, () => new KafkaError("_TRANSPORT"));
					isOpen = true;
					const answer = await connection.request(api, body, Math.max(end - Date.now(), 1));
					return { answer, version: connection.version(api) };
				} catch (error) {
					if (this.#isClosed) throw error;
					if (error instanceof KafkaError && error.codeName === "_TIMED_OUT" && Date.now() >= end) throw error;
					if (isOpen && lost++ === mostRetries) throw error;
				}
			}
			if (Date.now() >= end) throw new KafkaError("_TRANSPORT");
			await sleep(Math.min(50, Math.max(end - Date.now(), 0)));
		}
	}

	/** What the brokers know about topics, and who the brokers are. */
	async metadata(topics: readonly string[], timeout: number): Promise<ClusterFacts> {
		const canCreate = this.options.config.bool("allow.auto.create.topics");
		const { answer, version } = await this.ask("metadata", writeMetadata(topics, canCreate), timeout);
		const facts = readMetadata(answer, version);
		if (facts.brokers.length > 0) {
			this.#brokers.clear();
			for (const { id, host, port } of facts.brokers) this.#brokers.set(id, { host, port });
		}
		for (const { name, error, partitions } of facts.topics) this.#topics.set(name, { error, partitions });
		return facts;
	}

	/** Facts about a topic. It may well have an error. */
	async topic(name: string, timeout: number): Promise<TopicFacts> {
		const { topics } = await this.metadata([name], timeout);
		const found = topics.find((topic) => topic.name === name);
		if (!found) throw new KafkaError("_UNKNOWN_TOPIC");
		return found;
	}

	/** The offsets for times or ends, in the order of the queries; -1 if there is no message that is new enough. */
	async listOffsets(topic: string, queries: readonly OffsetQuery[], timeout: number): Promise<number[]> {
		const end = Date.now() + timeout;
		const found = new Map<OffsetQuery, number>();
		const { config } = this.options;
		const isolation = config.number("isolation.level");
		const backoff = new Backoff(config.number("retry.backoff.ms"), config.number("retry.backoff.max.ms"));
		let last: unknown = new KafkaError("_TIMED_OUT");
		for (let isFirst = true; found.size < queries.length; isFirst = false) {
			const open = queries.filter((query) => !found.has(query));
			const rest = end - Date.now();
			if (rest <= 0) throw last;
			const isUnknown = open.some(({ partition }) => this.leader(topic, partition) < 0);
			if (!isFirst || isUnknown) {
				const { error, partitions } = await this.topic(topic, rest);
				if (error !== 0 && !passingErrors.has(error)) throw new KafkaError(error);
				const missing = open.find(({ partition }) => !partitions.some((facts) => facts.partition === partition));
				if (missing && partitions.length > 0) throw new KafkaError("_UNKNOWN_PARTITION");
			}
			const leaders = new Map<number, OffsetQuery[]>();
			for (const query of open) {
				const leader = this.leader(topic, query.partition);
				if (leader >= 0) leaders.set(leader, [...(leaders.get(leader) ?? []), query]);
			}
			const results = await Promise.allSettled(
				[...leaders].map(async ([leader, own]) => {
					const connection = await within(this.connection(leader, "ask", rest), rest, timedOut);
					// One time for each partition in a request.
					for (let rows = own; rows.length > 0; ) {
						const now = rows.filter(({ partition }, i) => rows.findIndex((row) => row.partition === partition) === i);
						rows = rows.filter((row) => !now.includes(row));
						const version = connection.version("listOffsets");
						const body = writeListOffsets(version, topic, now, isolation);
						for (const { partition, error, offset } of readListOffsets(
							await connection.request("listOffsets", body, Math.max(end - Date.now(), 1)),
							version,
						)) {
							if (error === 0) found.set(now.find((query) => query.partition === partition)!, offset);
							else throw new KafkaError(error);
						}
					}
				}),
			);
			for (const result of results) {
				if (result.status === "fulfilled") continue;
				last = result.reason;
				if (!(last instanceof KafkaError) || !(passingErrors.has(last.code) || staleErrors.has(last.code))) throw last;
			}
			if (found.size < queries.length) await sleep(Math.min(backoff.next(), Math.max(end - Date.now(), 0)));
		}
		return queries.map((query) => found.get(query)!);
	}

	/** The first offset of each partition, and the one that its next message will get. */
	async watermarks(
		topic: string,
		partitions: readonly number[],
		timeout: number,
	): Promise<{ readonly low: number; readonly high: number }[]> {
		const queries = [EARLIEST, LATEST].flatMap((time) => partitions.map((partition) => ({ partition, time })));
		const offsets = await this.listOffsets(topic, queries, timeout);
		return partitions.map((_, i) => ({ low: offsets[i]!, high: offsets[partitions.length + i]! }));
	}

	consumer(topic: string): KafkaConsumer {
		return new KafkaConsumer(this, topic);
	}

	producer(topic: string): KafkaProducer {
		return new KafkaProducer(this, topic);
	}

	close(): void {
		this.#isClosed = true;
		for (const { connection } of this.#slots.values()) {
			connection?.then(
				(open) => open.close(),
				() => {},
			);
		}
		this.#slots.clear();
	}
}
