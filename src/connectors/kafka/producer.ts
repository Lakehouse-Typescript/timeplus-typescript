import { Backoff } from "../timing.ts";
import type { KafkaClient } from "./client.ts";
import { errorCode, KafkaError, passingErrors, staleErrors } from "./errors.ts";
import { type Partitioner, partitionerFor } from "./partitioner.ts";
import { readInitProducer, readProduce, writeInitProducer, writeProduce } from "./protocol.ts";
import { BatchBuilder, type MessageHeader } from "./records.ts";

/** Writes messages in batches. One batch of a partition is underway at a time, so that their order stays. */

const inherited = 5;
const duplicate = errorCode("DUPLICATE_SEQUENCE_NUMBER");
/** The broker does not know the producer as it was any more. A new one goes on. */
const lostProducer = new Set(
	["OUT_OF_ORDER_SEQUENCE_NUMBER", "UNKNOWN_PRODUCER_ID", "INVALID_PRODUCER_EPOCH", "INVALID_PRODUCER_ID_MAPPING"].map(errorCode),
);

interface Batch {
	readonly builder: BatchBuilder;
	/** When it was begun. */
	readonly time: number;
}

/** What a broker has given to the producer. `number` counts how many there were. */
interface Identity {
	readonly producerId: number;
	readonly epoch: number;
	readonly number: number;
}

/** What waits to be written to one partition. */
interface Lane {
	readonly partition: number;
	readonly batches: Batch[];
	/** The bytes of the first batch as they were sent, so that it is the same when it is sent again. */
	sent?: Uint8Array;
	sequence: number;
	producer: number;
	isBusy: boolean;
	notBefore: number;
	readonly backoff: Backoff;
}

export class KafkaProducer {
	readonly #client: KafkaClient;
	readonly topic: string;
	readonly #lanes = new Map<number, Lane>();
	readonly #partitioner: Partitioner;
	readonly #codec: number;
	readonly #level: number;
	readonly #linger: number;
	readonly #mostMessages: number;
	readonly #mostBytes: number;
	#identity: Promise<Identity> | undefined;
	#identities = 0;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#timerAt = Number.POSITIVE_INFINITY;
	#isUrgent = false;
	#isLooking = false;
	#waiting: (() => void)[] = [];
	/** Messages and bytes that have not arrived yet. */
	outstanding = 0;
	outstandingBytes = 0;
	/** Messages that did not arrive, and why the last one did not. */
	failed = 0;
	lastError: KafkaError | undefined;

	constructor(client: KafkaClient, topic: string) {
		this.#client = client;
		this.topic = topic;
		const { config } = client.options;
		this.#partitioner = partitionerFor(config.string("partitioner"), config.number("sticky.partitioning.linger.ms"));
		const own = config.number("compression.codec", "topic");
		this.#codec = own === inherited ? config.number("compression.codec", "global") : own;
		this.#level = config.number("compression.level");
		this.#linger = config.number("linger.ms");
		this.#mostMessages = config.number("batch.num.messages");
		this.#mostBytes = config.number("batch.size");
	}

	partitionOf(key: Uint8Array | undefined, partitions: number): number {
		return this.#partitioner(key, partitions);
	}

	/** Takes a message in. If this gives a promise, the queue is full until it is done. */
	send(
		partition: number,
		time: number,
		key: Uint8Array | undefined,
		value: Uint8Array | undefined,
		headers: readonly MessageHeader[] = [],
	): Promise<void> | undefined {
		const { config } = this.#client.options;
		const size = (key?.length ?? 0) + (value?.length ?? 0);
		if (size > config.number("message.max.bytes")) throw new KafkaError("MSG_SIZE_TOO_LARGE");
		let lane = this.#lanes.get(partition);
		if (!lane) {
			const backoff = new Backoff(config.number("retry.backoff.ms"), config.number("retry.backoff.max.ms"));
			lane = { partition, batches: [], sequence: 0, producer: 0, isBusy: false, notBefore: 0, backoff };
			this.#lanes.set(partition, lane);
		}
		let batch = lane.batches.at(-1);
		const isFull =
			batch &&
			(batch.builder.count >= this.#mostMessages ||
				batch.builder.size + size > this.#mostBytes ||
				(lane.isBusy && lane.batches.length === 1));
		if (!batch || isFull) {
			batch = { builder: new BatchBuilder(), time: Date.now() };
			lane.batches.push(batch);
			this.#schedule(lane.batches.length > 1 ? 0 : this.#linger);
		}
		const before = batch.builder.size;
		batch.builder.add(time, key, value, headers);
		this.outstanding++;
		this.outstandingBytes += batch.builder.size - before;
		if (!this.#isCrowded) return undefined;
		this.#schedule(0);
		return new Promise((done) => {
			const look = (): void => {
				if (this.#isCrowded && !this.#client.isClosed) this.#waiting.push(look);
				else done();
			};
			look();
		});
	}

	get #isCrowded(): boolean {
		const { config } = this.#client.options;
		const most = config.number("queue.buffering.max.messages");
		return (most > 0 && this.outstanding >= most) || this.outstandingBytes >= config.number("queue.buffering.max.kbytes") * 1024;
	}

	/** Sends everything at once and waits until it has arrived or failed. Returns false if that takes too long. */
	async flush(timeout: number): Promise<boolean> {
		const end = Date.now() + timeout;
		this.#isUrgent = true;
		try {
			while (this.outstanding > 0) {
				const rest = end - Date.now();
				if (rest <= 0 || this.#client.isClosed) return false;
				this.#schedule(0);
				await new Promise<void>((done) => {
					const timer = setTimeout(done, rest);
					this.#waiting.push(() => {
						clearTimeout(timer);
						done();
					});
				});
			}
			return true;
		} finally {
			this.#isUrgent = false;
		}
	}

	#schedule(wait: number): void {
		const at = Date.now() + wait;
		if (at >= this.#timerAt) return;
		clearTimeout(this.#timer);
		this.#timerAt = at;
		this.#timer = setTimeout(() => {
			this.#timerAt = Number.POSITIVE_INFINITY;
			this.#serve();
		}, wait);
	}

	/** Sends what is ready: one request to each broker with a batch for each of its partitions. */
	#serve(): void {
		if (this.#client.isClosed) return;
		const now = Date.now();
		const ready = new Map<number, Lane[]>();
		let next = Number.POSITIVE_INFINITY;
		for (const lane of this.#lanes.values()) {
			const [first] = lane.batches;
			if (!first || lane.isBusy) continue;
			const isFull = lane.batches.length > 1 || this.#isUrgent || lane.sent !== undefined;
			const wait = Math.max(isFull ? 0 : first.time + this.#linger - now, lane.notBefore - now);
			if (wait > 0) {
				next = Math.min(next, wait);
				continue;
			}
			const leader = this.#client.leader(this.topic, lane.partition);
			const known = ready.get(leader);
			if (known) known.push(lane);
			else ready.set(leader, [lane]);
		}
		if (next < Number.POSITIVE_INFINITY) this.#schedule(Math.ceil(next));
		for (const [leader, lanes] of ready) {
			if (leader < 0) void this.#look(lanes);
			else void this.#produce(leader, lanes);
		}
	}

	/** Looks for the brokers of partitions. */
	async #look(lanes: readonly Lane[]): Promise<void> {
		if (this.#isLooking) return;
		this.#isLooking = true;
		const { config } = this.#client.options;
		try {
			const { error, partitions } = await this.#client.topic(this.topic, config.number("socket.timeout.ms"));
			if (error !== 0 && !passingErrors.has(error)) throw new KafkaError(error);
			for (const lane of lanes) {
				if (partitions.some(({ partition }) => partition === lane.partition)) continue;
				if (error === 0) this.#finish(lane, new KafkaError("_UNKNOWN_PARTITION"));
			}
		} catch (error) {
			if (error instanceof KafkaError && !passingErrors.has(error.code)) for (const lane of lanes) this.#finish(lane, error);
		}
		this.#isLooking = false;
		this.#expire(lanes);
		for (const lane of lanes) lane.notBefore = Date.now() + lane.backoff.next();
		this.#schedule(0);
	}

	/** Messages do not wait for ever if there is a limit. */
	#expire(lanes: readonly Lane[]): void {
		const limit = this.#client.options.config.number("message.timeout.ms");
		if (limit === 0) return;
		for (const lane of lanes) {
			while (lane.batches.length > 0 && Date.now() - lane.batches[0]!.time > limit) this.#finish(lane, new KafkaError("_MSG_TIMED_OUT"));
		}
	}

	/** The number that lets brokers notice a batch that comes twice. */
	#identify(): Promise<Identity> {
		this.#identity ??= this.#askIdentity().catch((error) => {
			this.#identity = undefined;
			throw error;
		});
		return this.#identity;
	}

	async #askIdentity(): Promise<Identity> {
		const number = ++this.#identities;
		const { config } = this.#client.options;
		if (!config.bool("enable.idempotence")) return { producerId: -1, epoch: -1, number };
		const body = writeInitProducer(config.number("transaction.timeout.ms"));
		const { answer } = await this.#client.ask("initProducerId", body, config.number("socket.timeout.ms"));
		const { error, producerId, epoch } = readInitProducer(answer);
		if (error !== 0) throw new KafkaError(error);
		return { producerId, epoch, number };
	}

	async #produce(leader: number, lanes: readonly Lane[]): Promise<void> {
		const { config, log } = this.#client.options;
		for (const lane of lanes) lane.isBusy = true;
		const acks = config.number("request.required.acks");
		const timeout = config.number("request.timeout.ms");
		const fail = (lane: Lane, error: KafkaError): void => {
			const isLost = lostProducer.has(error.code);
			if (error.code === duplicate) this.#finish(lane);
			else if (error.code > 0 && !isLost && !passingErrors.has(error.code)) this.#finish(lane, error);
			else {
				if (isLost) {
					this.#identity = undefined;
					delete lane.sent;
				}
				log("warning", `${this.topic} [${lane.partition}]: ${error.message}`);
				lane.notBefore = Date.now() + lane.backoff.next();
			}
		};
		try {
			const { producerId, epoch, number } = await this.#identify();
			const targets = lanes.map((lane) => {
				if (lane.producer !== number) {
					lane.producer = number;
					lane.sequence = 0;
					delete lane.sent;
				}
				const { builder } = lane.batches[0]!;
				const sequence = producerId < 0 ? -1 : lane.sequence;
				lane.sent ??= builder.finish({ codec: this.#codec, level: this.#level, producerId, epoch, sequence });
				return { topic: this.topic, partition: lane.partition, batch: lane.sent };
			});
			const connection = await this.#client.connection(leader, "produce");
			const body = writeProduce(targets, { acks, timeout });
			if (acks === 0) {
				connection.tell("produce", body);
				for (const lane of lanes) this.#finish(lane);
			} else {
				const answer = await connection.request("produce", body, Math.max(timeout + 1000, config.number("socket.timeout.ms")));
				const facts = readProduce(answer, connection.version("produce"));
				let isStale = false;
				for (const lane of lanes) {
					const error = facts.find(({ partition }) => partition === lane.partition)?.error ?? errorCode("_BAD_MSG");
					if (error === 0) this.#finish(lane);
					else fail(lane, new KafkaError(error));
					isStale ||= staleErrors.has(error);
				}
				if (isStale) await this.#refresh();
			}
		} catch (cause) {
			if (this.#client.isClosed) return;
			const error = cause instanceof KafkaError ? cause : new KafkaError("_FAIL", (cause as Error).message, { cause });
			for (const lane of lanes) fail(lane, error);
			await this.#refresh();
		} finally {
			for (const lane of lanes) lane.isBusy = false;
			this.#expire(lanes);
			this.#schedule(0);
		}
	}

	async #refresh(): Promise<void> {
		try {
			await this.#client.topic(this.topic, this.#client.options.config.number("socket.timeout.ms"));
		} catch (error) {
			this.#client.options.log("warning", (error as Error).message);
		}
	}

	/** The first batch of a partition is done, for better or worse. */
	#finish(lane: Lane, error?: KafkaError): void {
		const batch = lane.batches.shift();
		if (!batch) return;
		const { count, size } = batch.builder;
		delete lane.sent;
		lane.backoff.reset();
		lane.notBefore = 0;
		if (error) {
			this.failed += count;
			this.lastError = error;
		} else lane.sequence = (lane.sequence + count) % 2 ** 31;
		this.outstanding -= count;
		this.outstandingBytes -= size - new BatchBuilder().size;
		const waiting = this.#waiting;
		this.#waiting = [];
		for (const wake of waiting) wake();
	}

	/** Starts to count failures anew. */
	forgetFailures(): void {
		this.failed = 0;
		this.lastError = undefined;
	}

	/** Forgets what is still waiting. The client stays open. */
	close(): void {
		clearTimeout(this.#timer);
		this.#lanes.clear();
	}
}
