import { Backoff, sleep } from "../timing.ts";
import type { KafkaClient } from "./client.ts";
import { errorCode, errorText, KafkaError, staleErrors } from "./errors.ts";
import { EARLIEST, type FetchedPartition, LATEST, readFetch, writeFetch } from "./protocol.ts";
import { type MessageRange, type Messages, readRecords } from "./records.ts";

/** Reads partitions ahead of what is asked for: one request at a time to each broker, for all of its partitions. */

const outOfRange = errorCode("OFFSET_OUT_OF_RANGE");
const unknownTopic = errorCode("UNKNOWN_TOPIC_OR_PART");

/** The messages of a partition that have come and were not taken yet. */
export class PartitionQueue {
	readonly partition: number;
	/** The next offset to fetch. */
	offset: number;
	/** The first offset that there is, and the one that the next message will get; -1 if they are not known yet. */
	low = -1;
	high = -1;
	/** Broker to fetch from; -1 while it is looked for. */
	broker = -1;
	/** Not to be fetched before this time. */
	notBefore = 0;
	count = 0;
	bytes = 0;
	#batches: MessageRange[] = [];
	#error: KafkaError | undefined;
	#wake: (() => void) | undefined;
	readonly #taken: () => void;

	constructor(partition: number, offset: number, taken: () => void) {
		this.partition = partition;
		this.offset = offset;
		this.#taken = taken;
	}

	push(messages: Messages): void {
		this.#batches.push({ messages, start: 0, end: messages.count });
		this.count += messages.count;
		this.bytes += messages.bytes.length;
	}

	fail(error: KafkaError): void {
		this.#error = error;
		this.wake();
	}

	wake(): void {
		this.#wake?.();
		this.#wake = undefined;
	}

	/** Goes on somewhere else. */
	seek(offset: number): void {
		this.offset = offset;
		this.#batches = [];
		this.count = 0;
		this.bytes = 0;
		this.#error = undefined;
		this.notBefore = 0;
		this.#taken();
	}

	/** Up to `most` messages, or none if there are none now. An error comes after the messages before it. */
	take(most: number): MessageRange[] {
		if (this.count === 0) {
			const error = this.#error;
			this.#error = undefined;
			if (error) throw error;
			return [];
		}
		const taken: MessageRange[] = [];
		for (let rest = most; rest > 0 && this.#batches.length > 0; ) {
			const { messages, start, end } = this.#batches[0]!;
			const stop = Math.min(end, start + rest);
			taken.push({ messages, start, end: stop });
			rest -= stop - start;
			this.count -= stop - start;
			if (stop < end) this.#batches[0] = { messages, start: stop, end };
			else {
				this.#batches.shift();
				this.bytes -= messages.bytes.length;
			}
		}
		this.#taken();
		return taken;
	}

	/** Waits until there is something to take, but not longer than some milliseconds. */
	wait(timeout: number): Promise<void> {
		if (this.count > 0 || this.#error) return Promise.resolve();
		return new Promise((done) => {
			const timer = setTimeout(() => this.wake(), timeout);
			this.#wake = () => {
				clearTimeout(timer);
				done();
			};
		});
	}
}

export class KafkaConsumer {
	readonly #client: KafkaClient;
	readonly topic: string;
	readonly #partitions = new Map<number, PartitionQueue>();
	readonly #loops = new Set<number>();
	/** Ends the waiting of loops that have nothing to do. */
	#wake: (() => void)[] = [];
	#isLooking = false;
	#unknownSince = 0;
	#isStopped = false;

	constructor(client: KafkaClient, topic: string) {
		this.#client = client;
		this.topic = topic;
	}

	/** Begins to read a partition at an offset, which may be {@link EARLIEST} or {@link LATEST}. */
	start(partition: number, offset: number): PartitionQueue {
		const queue = new PartitionQueue(partition, offset, () => this.#signal());
		this.#partitions.set(partition, queue);
		queue.broker = this.#client.leader(this.topic, partition);
		this.#assign();
		return queue;
	}

	stop(partition: number): void {
		this.#partitions.delete(partition);
		this.#signal();
	}

	get isIdle(): boolean {
		return this.#partitions.size === 0;
	}

	get #isClosed(): boolean {
		return this.#isStopped || this.#client.isClosed;
	}

	close(): void {
		this.#isStopped = true;
		this.#partitions.clear();
		this.#signal();
		this.#client.close();
	}

	#signal(): void {
		const wake = this.#wake;
		this.#wake = [];
		for (const one of wake) one();
	}

	/** Waits until something changes, or for some time. */
	#changed(timeout: number): Promise<void> {
		return new Promise((done) => {
			const timer = setTimeout(done, timeout);
			this.#wake.push(() => {
				clearTimeout(timer);
				done();
			});
		});
	}

	/** Sees to it that all partitions are read from their brokers. */
	#assign(): void {
		for (const { broker } of this.#partitions.values()) {
			if (broker < 0) void this.#look();
			else if (!this.#loops.has(broker)) {
				this.#loops.add(broker);
				void this.#run(broker).finally(() => this.#loops.delete(broker));
			}
		}
		this.#signal();
	}

	/** Looks for the brokers of the partitions that have none. */
	async #look(): Promise<void> {
		if (this.#isLooking) return;
		this.#isLooking = true;
		const { config, log } = this.#client.options;
		const backoff = new Backoff(config.number("retry.backoff.ms"), config.number("retry.backoff.max.ms"));
		const homeless = (): PartitionQueue[] => [...this.#partitions.values()].filter(({ broker }) => broker < 0);
		while (!this.#isClosed && homeless().length > 0) {
			await sleep(backoff.next());
			try {
				const { error } = await this.#client.topic(this.topic, config.number("socket.timeout.ms"));
				if (error === unknownTopic) {
					// A new topic takes a while until all brokers know it.
					this.#unknownSince ||= Date.now();
					if (Date.now() - this.#unknownSince < config.number("topic.metadata.propagation.max.ms")) continue;
					this.#unknownSince = 0;
					const text = `Subscribed topic not available: ${this.topic}: ${errorText(error)}`;
					for (const queue of homeless()) queue.fail(new KafkaError(error, text));
					continue;
				}
				this.#unknownSince = 0;
				for (const queue of homeless()) queue.broker = this.#client.leader(this.topic, queue.partition);
			} catch (error) {
				if (!this.#isClosed) log("warning", (error as Error).message);
			}
		}
		this.#isLooking = false;
		if (!this.#isClosed) this.#assign();
	}

	/** Fetches from one broker as long as it has partitions. */
	async #run(broker: number): Promise<void> {
		const { config, log } = this.#client.options;
		const most = config.number("queued.min.messages");
		const mostBytes = config.number("queued.max.messages.kbytes") * 1024;
		const isolation = config.number("isolation.level");
		const backoff = new Backoff(config.number("fetch.error.backoff.ms"), config.number("reconnect.backoff.max.ms"));
		const options = {
			maxWait: config.number("fetch.wait.max.ms"),
			minBytes: config.number("fetch.min.bytes"),
			maxBytes: config.fetchMaxBytes,
			isolation,
			rack: config.string("client.rack"),
		};
		for (;;) {
			if (this.#isClosed) return;
			const own = [...this.#partitions.values()].filter((queue) => queue.broker === broker);
			if (own.length === 0) return;
			const now = Date.now();
			const wanted = own.filter(({ count, bytes, notBefore }) => count < most && bytes < mostBytes && notBefore <= now);
			if (wanted.length === 0) {
				const later = own.map(({ notBefore }) => notBefore - now).filter((wait) => wait > 0);
				await this.#changed(Math.min(1000, ...later));
				continue;
			}
			try {
				await this.#findStart(wanted.filter(({ offset }) => offset < 0));
				const connection = await this.#client.connection(broker, "fetch");
				const version = connection.version("fetch");
				const asked = new Map(wanted.map((queue) => [queue, queue.offset]));
				const maxBytes = config.number("max.partition.fetch.bytes");
				const targets = wanted.map(({ partition, offset }) => ({ topic: this.topic, partition, offset, maxBytes }));
				const timeout = config.number("socket.timeout.ms") + options.maxWait;
				const { error, partitions } = readFetch(await connection.request("fetch", writeFetch(version, targets, options), timeout), version);
				if (error !== 0) throw new KafkaError(error);
				backoff.reset();
				for (const fetched of partitions) {
					const queue = this.#partitions.get(fetched.partition);
					// Someone may have moved it in the meantime.
					if (queue && queue.offset === asked.get(queue)) this.#receive(queue, fetched, isolation);
				}
				if (wanted.some((queue) => queue.broker !== broker)) this.#assign();
			} catch (error) {
				if (this.#isClosed) return;
				log("warning", (error as Error).message);
				// The broker may have gone away, and others have its partitions now.
				for (const queue of own) queue.broker = -1;
				await sleep(backoff.next());
				this.#assign();
			}
		}
	}

	/** Turns a name for an end into an offset. */
	async #findStart(queues: readonly PartitionQueue[]): Promise<void> {
		if (queues.length === 0) return;
		const { config } = this.#client.options;
		const queries = queues.map(({ partition, offset }) => ({ partition, time: offset === LATEST ? LATEST : EARLIEST }));
		const offsets = await this.#client.listOffsets(this.topic, queries, config.number("socket.timeout.ms"));
		for (const [i, queue] of queues.entries()) if (queue.offset < 0) queue.offset = offsets[i]!;
	}

	#receive(queue: PartitionQueue, { error, records, low, end, stable, aborted }: FetchedPartition, isolation: number): void {
		const { config, log } = this.#client.options;
		const name = `${this.topic} [${queue.partition}]`;
		if (error === outOfRange) {
			const reset = config.number("auto.offset.reset");
			if (reset === EARLIEST || reset === LATEST) {
				log("warning", `${name}: offset ${queue.offset} is out of range, goes on at the ${reset === LATEST ? "end" : "beginning"}`);
				queue.offset = reset;
			} else {
				queue.fail(new KafkaError("_AUTO_OFFSET_RESET", `fetch failed due to requested offset not available on the broker`));
				queue.notBefore = Date.now() + 1000;
			}
			return;
		}
		if (staleErrors.has(error)) {
			queue.broker = -1;
			return;
		}
		if (error !== 0) {
			queue.fail(new KafkaError(error, `Fetch from broker ${queue.broker} failed: ${errorText(error)}`));
			queue.notBefore = Date.now() + config.number("fetch.error.backoff.ms");
			return;
		}
		queue.high = isolation === 0 || stable < 0 ? end : stable;
		if (low >= 0) queue.low = low;
		if (records.length === 0) return;
		try {
			const { batches, next } = readRecords(records, queue.offset, {
				checksCrc: config.bool("check.crcs"),
				aborted: isolation === 0 ? [] : aborted,
			});
			for (const messages of batches) queue.push(messages);
			queue.offset = next;
			if (batches.length > 0) queue.wake();
		} catch (cause) {
			queue.fail(cause instanceof KafkaError ? cause : new KafkaError("_BAD_COMPRESSION", (cause as Error).message, { cause }));
			queue.notBefore = Date.now() + config.number("fetch.error.backoff.ms");
		}
	}
}
