import { stringToBytes } from "../../common/bstr.ts";
import { BigEndianWriter } from "../big-endian.ts";
import { Backoff, sleep } from "../timing.ts";
import { type PulsarClient, patience } from "./client.ts";
import type { Log, PulsarConnection } from "./connection.ts";
import { PulsarError, serverError } from "./errors.ts";
import { hashKey } from "./key-hash.ts";
import type { Properties } from "./messages.ts";
import { addToBatch, type Command, type CommandBody, type SingleMetadata, sendFrame } from "./protocol.ts";

export interface ProducerOptions {
	readonly topic: string;
	readonly name: string;
	/** A batch is sent when it has so many messages or bytes, or is so many milliseconds old. */
	readonly batch: { readonly messages: number; readonly bytes: number; readonly delay: number };
	/** So many messages may be underway to a partition; 0 stands for any number. */
	readonly mostPending: number;
}

/** So many bytes may be underway to a partition. */
const mostPendingBytes = 64 << 20;

/** What a batch has besides its messages. */
const batchRoom = 1024;

interface Batch {
	readonly output: BigEndianWriter;
	readonly sequenceId: number;
	readonly time: number;
	count: number;
	/** Bytes of the messages alone. */
	size: number;
}

/** A batch that was sent. */
interface Sent {
	readonly frame: Uint8Array;
	readonly sequenceId: number;
	readonly count: number;
	/** When it counts as lost. */
	readonly deadline: number;
}

/** Hears how many messages have arrived or failed. */
type Settle = (count: number, error?: PulsarError) => void;

/** Writes to one partition. */
class Lane {
	readonly #client: PulsarClient;
	readonly #topic: string;
	readonly #options: ProducerOptions;
	readonly #log: Log;
	readonly #settle: Settle;
	readonly #producerId: number;
	#name: string;
	#epoch = 0;
	#connection: PulsarConnection | undefined;
	#sequence = 0;
	#batch: Batch | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#watch: ReturnType<typeof setTimeout> | undefined;
	#sent: Sent[] = [];
	#isWorking = false;
	#isClosed = false;
	/** Messages that have not arrived, and the bytes of those that were sent. */
	#outstanding = 0;
	#sentBytes = 0;

	constructor(client: PulsarClient, topic: string, options: ProducerOptions, log: Log, settle: Settle) {
		this.#client = client;
		this.#topic = topic;
		this.#options = options;
		this.#log = log;
		this.#settle = settle;
		this.#producerId = client.newId();
		this.#name = options.name;
	}

	async open(): Promise<void> {
		this.#isWorking = true;
		try {
			await this.#client.insist(() => this.#register());
		} finally {
			this.#isWorking = false;
		}
		if (!this.#connection) this.#lose("The connection is gone");
	}

	async #register(): Promise<void> {
		const producerId = this.#producerId;
		const connection = await this.#client.connectionFor(this.#topic);
		connection.listenToProducer(producerId, {
			onCommand: (command) => {
				if (connection === this.#connection) this.#hear(command);
			},
			onEnd: (error) => {
				if (connection === this.#connection) this.#lose(error.message);
			},
		});
		try {
			const { body } = await connection.request("producer", {
				topic: this.#topic,
				producerId,
				name: this.#name,
				encrypted: false,
				epoch: this.#epoch++,
				hasOwnName: true,
				accessMode: 0,
			});
			const { name, lastSequenceId = -1 } = body as CommandBody<"producerSuccess">;
			this.#name = name ?? this.#name;
			if (this.#sequence === 0) this.#sequence = lastSequenceId + 1;
		} catch (error) {
			connection.forgetProducer(producerId);
			if ((error as PulsarError).result === "TimeOut") connection.request("closeProducer", { producerId }).catch(() => {});
			throw error;
		}
		if (this.#isClosed) {
			connection.forgetProducer(producerId);
			connection.request("closeProducer", { producerId }).catch(() => {});
			return;
		}
		if (!connection.isOpen) throw new PulsarError("ResultDisconnected");
		this.#connection = connection;
		for (const { frame } of this.#sent) connection.sendBytes(frame);
	}

	#lose(reason: string): void {
		this.#connection?.forgetProducer(this.#producerId);
		this.#connection = undefined;
		if (!this.#isWorking && !this.#isClosed) void this.#comeBack(reason);
	}

	async #comeBack(reason: string): Promise<void> {
		this.#isWorking = true;
		this.#log("information", `${this.#topic}: ${reason}, writing goes on with a new producer`);
		const backoff = new Backoff(100, 60_000);
		while (!this.#connection && !this.#isClosed && !this.#client.isClosed) {
			await sleep(backoff.next());
			if (this.#isClosed) break;
			try {
				await this.#register();
			} catch (error) {
				this.#log("warning", `Failed to reconnect producer: ${this.#topic}: ${(error as Error).message}`);
			}
		}
		this.#isWorking = false;
	}

	#hear({ name, body }: Command): void {
		if (name === "closeProducer") {
			this.#lose("The broker has closed the producer");
			return;
		}
		if (name !== "sendReceipt" && name !== "sendError") return;
		const first = this.#sent[0];
		// An answer for messages that have failed already.
		if (!first || body.sequenceId! < first.sequenceId) return;
		if (name === "sendReceipt" && body.sequenceId === first.sequenceId) {
			this.#sent.shift();
			this.#done(first);
			return;
		}
		const error = name === "sendError" ? serverError(body.error, body.message) : new PulsarError("UnknownError");
		this.#log("warning", `${this.#topic}: ${error.message}`);
		if (error.result === "ChecksumError" || error.result === "TopicTerminated" || error.result === "ResultNotAllowedError") {
			this.#sent.shift();
			this.#done(first, error);
			return;
		}
		// Everything is sent once more.
		const connection = this.#connection;
		this.#lose(error.message);
		connection?.request("closeProducer", { producerId: this.#producerId }).catch(() => {});
	}

	/** Too much is underway. */
	get isCrowded(): boolean {
		const { mostPending } = this.#options;
		return (mostPending > 0 && this.#outstanding >= mostPending) || this.#sentBytes >= mostPendingBytes;
	}

	#done({ count, frame }: Sent, error?: PulsarError): void {
		this.#outstanding -= count;
		this.#sentBytes -= frame.length;
		this.#settle(count, error);
	}

	#guard(): void {
		this.#watch ??= setTimeout(
			() => {
				this.#watch = undefined;
				const first = this.#sent[0];
				if (!first) return;
				if (first.deadline <= Date.now()) {
					const lost = this.#sent;
					this.#sent = [];
					for (const batch of lost) this.#done(batch, new PulsarError("TimeOut"));
				} else this.#guard();
			},
			Math.max(this.#sent[0]!.deadline - Date.now(), 1),
		);
	}

	add(payload: Uint8Array, metadata: SingleMetadata): void {
		const { messages, bytes, delay } = this.#options.batch;
		if (this.#batch && (this.#batch.count >= messages || this.#batch.size + payload.length > bytes)) this.flush();
		if (!this.#batch) {
			this.#batch = {
				output: new BigEndianWriter(Math.min(payload.length + 64, bytes)),
				sequenceId: this.#sequence,
				time: Date.now(),
				count: 0,
				size: 0,
			};
			this.#timer = setTimeout(() => this.flush(), delay);
		}
		const batch = this.#batch;
		addToBatch(batch.output, { ...metadata, sequenceId: this.#sequence++, payloadSize: payload.length }, payload);
		batch.count++;
		batch.size += payload.length;
		this.#outstanding++;
		if (batch.count >= messages || batch.size >= bytes) this.flush();
	}

	/** Sends the batch that is being filled. */
	flush(): void {
		const batch = this.#batch;
		if (!batch) return;
		clearTimeout(this.#timer);
		this.#batch = undefined;
		const { count, output, sequenceId, time } = batch;
		const most = this.#connection?.maxMessageSize ?? 5 << 20;
		if (output.length + batchRoom > most) {
			this.#outstanding -= count;
			this.#settle(count, new PulsarError("MessageTooBig"));
			return;
		}
		const command = { producerId: this.#producerId, sequenceId, messages: count };
		const metadata = { producerName: this.#name, sequenceId, publishTime: time, messagesInBatch: count };
		const frame = sendFrame(command, metadata, output.view());
		this.#sent.push({ frame, sequenceId, count, deadline: Date.now() + patience });
		this.#sentBytes += frame.length;
		this.#connection?.sendBytes(frame);
		this.#guard();
	}

	/** What has not arrived is given up. */
	async close(): Promise<void> {
		if (this.#isClosed) return;
		this.#isClosed = true;
		clearTimeout(this.#timer);
		clearTimeout(this.#watch);
		const connection = this.#connection;
		this.#connection = undefined;
		if (!connection) return;
		connection.forgetProducer(this.#producerId);
		await connection.request("closeProducer", { producerId: this.#producerId }).catch(() => {});
	}
}

/** Writes messages to a topic. Those without a key go to one partition after the other, some at a time. */
export class PulsarProducer {
	readonly #client: PulsarClient;
	readonly #options: ProducerOptions;
	readonly #log: Log;
	#lanes: Lane[] = [];
	#lane = Math.floor(Math.random() * 2 ** 31);
	/** Messages and bytes that the current partition has got in a row, and since when. */
	#row = { count: 0, size: 0, since: Date.now() };
	#waiting: (() => void)[] = [];
	#isClosed = false;
	/** Messages that have not arrived yet. */
	outstanding = 0;
	/** Messages that did not arrive, and why the last one did not. */
	failed = 0;
	lastError: PulsarError | undefined;
	readonly whenClosed: Promise<void>;
	#closed!: () => void;

	constructor(client: PulsarClient, options: ProducerOptions, log: Log) {
		this.#client = client;
		this.#options = options;
		this.#log = log;
		this.whenClosed = new Promise((done) => {
			this.#closed = done;
		});
	}

	async open(): Promise<void> {
		const partitions = await this.#client.partitionsOf(this.#options.topic);
		const settle: Settle = (count, error) => {
			this.outstanding -= count;
			if (error) {
				this.failed += count;
				this.lastError = error;
			}
			const waiting = this.#waiting;
			this.#waiting = [];
			for (const look of waiting) look();
		};
		this.#lanes = partitions.map((topic) => new Lane(this.#client, topic, this.#options, this.#log, settle));
		await Promise.all(this.#lanes.map((lane) => lane.open()));
	}

	#laneFor(size: number, key: string | undefined): Lane {
		const lanes = this.#lanes;
		if (lanes.length === 1) return lanes[0]!;
		if (key !== undefined) return lanes[hashKey(stringToBytes(key)) % lanes.length]!;
		const { messages, bytes, delay } = this.#options.batch;
		const now = Date.now();
		const row = this.#row;
		if (row.count >= messages || size >= bytes - row.size || now - row.since >= delay) {
			this.#row = { count: 1, size, since: now };
			this.#lane++;
		} else {
			row.count++;
			row.size += size;
		}
		return lanes[this.#lane % lanes.length]!;
	}

	/** Takes a message in. If this gives a promise, too much is underway until it is done. */
	send(payload: Uint8Array, key?: string, properties: Properties = []): Promise<void> | undefined {
		const lane = this.#laneFor(payload.length, key);
		this.outstanding++;
		lane.add(payload, {
			key,
			...(properties.length > 0 && { properties: properties.map(([name, value]) => ({ key: name, value })) }),
		});
		if (!lane.isCrowded) return undefined;
		lane.flush();
		return new Promise((done) => {
			const look = (): void => {
				if (lane.isCrowded && !this.#isClosed) this.#waiting.push(look);
				else done();
			};
			look();
		});
	}

	/** Sends what waits in batches. */
	flush(): void {
		for (const lane of this.#lanes) lane.flush();
	}

	/** Waits until all messages have arrived or failed. Returns false if that takes too long. */
	async settled(timeout: number): Promise<boolean> {
		const end = Date.now() + timeout;
		while (this.outstanding > 0 && !this.#isClosed) {
			const rest = end - Date.now();
			if (rest <= 0) return false;
			await new Promise<void>((done) => {
				const timer = setTimeout(done, rest);
				this.#waiting.push(() => {
					clearTimeout(timer);
					done();
				});
			});
		}
		return this.outstanding === 0;
	}

	/** Lets errors be forgotten that somebody has heard of. */
	forgetFailures(): void {
		this.failed = 0;
		this.lastError = undefined;
	}

	async close(): Promise<void> {
		if (this.#isClosed) return;
		this.#isClosed = true;
		await Promise.all(this.#lanes.map((lane) => lane.close()));
		for (const look of this.#waiting) look();
		this.#waiting = [];
		this.#closed();
	}
}
