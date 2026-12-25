import { Backoff, sleep } from "../timing.ts";
import type { PulsarClient } from "./client.ts";
import type { Log, PulsarConnection } from "./connection.ts";
import { PulsarError } from "./errors.ts";
import { compareIds, earliest, latest, type MessageId, MessageReader, type PulsarMessage, toMessageId } from "./messages.ts";
import type { CommandBody, MessageIdData } from "./protocol.ts";

export interface ReaderOptions {
	/** The whole name of a topic that has no partitions, or of a partition. */
	readonly topic: string;
	readonly name: string;
	/** The message before the first one to read, or a time in milliseconds since 1970. */
	readonly start: MessageId | number;
}

export interface LastMessage {
	readonly id: MessageId;
	/** The entry before the first one that the reader gets. */
	readonly place: MessageId | undefined;
	/** There was nothing to read when the reader has begun. */
	readonly isAtEnd: boolean;
}

const exclusive = 0;
const cumulative = 1;
/** So many messages may be underway or wait here. */
const queueSize = 1000;

/** What a broker needs to know about a message. */
const idData = ({ ledger, entry, batchIndex }: MessageId): MessageIdData => ({
	ledger,
	entry,
	...(batchIndex >= 0 && { batchIndex }),
});

const randomName = (): string =>
	Array.from(crypto.getRandomValues(new Uint8Array(5)), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Reads a topic from some place on. It comes back by itself when the connection breaks. */
export class PulsarReader {
	readonly #client: PulsarClient;
	readonly #options: ReaderOptions;
	readonly #log: Log;
	readonly #subscription = `reader-${randomName()}`;
	readonly #messages: MessageReader;
	#start: MessageId | number;
	/** The last message that has come. */
	#last: MessageId | undefined;
	#queue: PulsarMessage[] = [];
	#at = 0;
	#connection: PulsarConnection | undefined;
	#consumerId = 0;
	/** Messages that have come and gone since the broker was told that there is room for them. */
	#room = 0;
	#isWorking = false;
	#isClosed = false;
	#wake: (() => void) | undefined;
	readonly whenClosed: Promise<void>;
	#closed!: () => void;

	constructor(client: PulsarClient, options: ReaderOptions, log: Log) {
		this.#client = client;
		this.#options = options;
		this.#start = options.start;
		this.#log = log;
		this.#messages = new MessageReader((message) => log("error", `${options.topic}: ${message}`));
		this.whenClosed = new Promise((done) => {
			this.#closed = done;
		});
	}

	get topic(): string {
		return this.#options.topic;
	}

	/** Messages that wait to be taken. */
	get count(): number {
		return this.#queue.length - this.#at;
	}

	async open(): Promise<void> {
		this.#isWorking = true;
		try {
			await this.#client.insist(() => this.#subscribe());
		} finally {
			this.#isWorking = false;
		}
		if (!this.#connection) this.#lose("The connection is gone");
	}

	async #subscribe(): Promise<void> {
		const { topic, name } = this.#options;
		const connection = await this.#client.connectionFor(topic);
		const start = this.#last ?? this.#start;
		const isTime = typeof start === "number";
		await this.#newConsumer(connection, name, isTime ? latest : start);
		if (isTime) {
			// The broker lets go of the consumer, but not of the subscription.
			const consumerId = this.#consumerId;
			this.#consumerId = 0;
			await connection.request("seek", { consumerId, publishTime: start });
			connection.forgetConsumer(consumerId);
			await this.#newConsumer(connection, name, latest);
		}
		this.#room = 0;
		connection.send("flow", { consumerId: this.#consumerId, permits: queueSize });
	}

	async #newConsumer(connection: PulsarConnection, consumerName: string, start: MessageId): Promise<void> {
		const consumerId = this.#client.newId();
		const after = compareIds(start, latest) === 0 ? earliest : start;
		connection.listenToConsumer(consumerId, {
			onCommand: ({ name, body }, content) => {
				if (consumerId !== this.#consumerId) return;
				if (name === "message") {
					let count = 0;
					this.#messages.read(body.id ?? {}, content!, (message) => {
						count++;
						// A batch comes as a whole, even if some of it was read before.
						if (compareIds(message.id, after) > 0) this.#queue.push(message);
						else this.#room++;
					});
					this.#last = this.#queue.at(-1)?.id ?? this.#last;
					if (count === 0) this.#room += content!.metadata.messagesInBatch ?? 1;
					this.#giveRoom();
					if (this.count > 0) this.#wake?.();
				} else if (name === "closeConsumer") this.#lose("The broker has closed the consumer");
			},
			onEnd: (error) => {
				if (consumerId === this.#consumerId) this.#lose(error.message);
			},
		});
		this.#messages.reset();
		this.#consumerId = consumerId;
		this.#connection = connection;
		try {
			await connection.request("subscribe", {
				topic: this.#options.topic,
				subscription: this.#subscription,
				type: exclusive,
				consumerId,
				consumerName,
				priority: 0,
				durable: false,
				start: idData(start),
				readCompacted: false,
				initialPosition: 0,
				replicatesState: false,
			});
		} catch (error) {
			connection.forgetConsumer(consumerId);
			if ((error as PulsarError).result === "TimeOut") connection.request("closeConsumer", { consumerId }).catch(() => {});
			this.#connection = undefined;
			this.#consumerId = 0;
			throw error;
		}
		if (this.#isClosed) this.#leave();
	}

	#lose(reason: string): void {
		this.#connection?.forgetConsumer(this.#consumerId);
		this.#connection = undefined;
		this.#consumerId = 0;
		if (!this.#isWorking) void this.#comeBack(reason);
	}

	/** Subscribes again until that works. */
	async #comeBack(reason: string): Promise<void> {
		this.#isWorking = true;
		this.#log("information", `${this.topic}: ${reason}, reading goes on with a new consumer`);
		const backoff = new Backoff(100, 60_000);
		while (!this.#connection && !this.#isClosed && !this.#client.isClosed) {
			await sleep(backoff.next());
			if (this.#isClosed) break;
			try {
				await this.#subscribe();
			} catch (error) {
				this.#log("warning", `Failed to reconnect consumer: ${this.topic}: ${(error as Error).message}`);
			}
		}
		this.#isWorking = false;
	}

	#giveRoom(): void {
		if (this.#room < queueSize / 2 || !this.#connection) return;
		this.#connection.send("flow", { consumerId: this.#consumerId, permits: this.#room });
		this.#room = 0;
	}

	/** Waits until there is a message, but not longer than `timeout`. */
	async wait(timeout: number): Promise<void> {
		if (this.count > 0 || this.#isClosed) return;
		await new Promise<void>((done) => {
			const timer = setTimeout(done, timeout);
			this.#wake = () => {
				clearTimeout(timer);
				done();
			};
		});
		this.#wake = undefined;
	}

	/** Takes messages that are here. */
	take(most: number): PulsarMessage[] {
		const end = Math.min(this.#at + most, this.#queue.length);
		const found = this.#queue.slice(this.#at, end);
		this.#at = end;
		if (end === this.#queue.length) {
			this.#queue = [];
			this.#at = 0;
		}
		const last = found.at(-1);
		if (!last) return found;
		this.#room += found.length;
		this.#giveRoom();
		// Tells the broker that it does not have to keep what comes before.
		this.#connection?.send("ack", {
			consumerId: this.#consumerId,
			type: cumulative,
			ids: [{ ledger: last.id.ledger, entry: last.id.entry }],
		});
		return found;
	}

	/** Asks for the last message of the topic, and for the place where this reader has begun, if the broker knows that. */
	async lastMessage(): Promise<LastMessage> {
		return this.#client.insist(async () => {
			const connection = this.#connection;
			if (!connection) throw new PulsarError("NotConnected");
			const { body } = await connection.request("lastMessageId", { consumerId: this.#consumerId });
			const { id = {}, deletedUpTo } = body as CommandBody<"lastMessageIdAnswer">;
			const last = toMessageId(id);
			const place = deletedUpTo && { ...toMessageId(deletedUpTo), batchIndex: -1 };
			return { id: last, place, isAtEnd: last.entry < 0n || (place !== undefined && compareIds(place, { ...last, batchIndex: -1 }) >= 0) };
		});
	}

	/** Goes on behind another message. */
	async seek(after: MessageId): Promise<void> {
		this.#leave();
		this.#queue = [];
		this.#at = 0;
		this.#last = undefined;
		this.#start = after;
		await this.open();
	}

	#leave(): void {
		const [connection, consumerId] = [this.#connection, this.#consumerId];
		this.#connection = undefined;
		this.#consumerId = 0;
		if (!connection) return;
		connection.forgetConsumer(consumerId);
		connection.request("closeConsumer", { consumerId }).catch(() => {});
	}

	close(): void {
		if (this.#isClosed) return;
		this.#isClosed = true;
		this.#leave();
		this.#wake?.();
		this.#closed();
	}
}
