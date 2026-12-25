import { bytesToString, stringToBytes } from "../../src/common/bstr.ts";
import { BigEndianReader, BigEndianWriter } from "../../src/connectors/big-endian.ts";
import type { Connection } from "../../src/connectors/host.ts";
import {
	addToBatch,
	type Command,
	commandFrame,
	type MessageMetadata,
	readCommand,
	readContent,
	sendFrame,
} from "../../src/connectors/pulsar/protocol.ts";
import { Wire } from "../../src/connectors/wire.ts";
import { FakeHost } from "./fake-host.ts";

const ledger = 7n;
const brokerMetadataMagic = 0x0e02;
/** Numbers of errors. */
const authenticationError = 3;
const topicNotFound = 11;
const notAllowed = 22;

/** What a producer has sent at once, as it came. */
interface Entry {
	readonly content: Uint8Array;
	readonly metadata: MessageMetadata;
	/** The place of its last message in the topic. */
	readonly index: number;
}

interface Consumer {
	readonly id: number;
	readonly connection: Connection;
	readonly entries: readonly Entry[];
	readonly partition: number;
	readonly subscription: string;
	/** The next entry to give. */
	next: number;
	/** The entry before the first one that was not acknowledged. */
	done: number;
	permits: number;
}

export interface Sent {
	readonly payload: string;
	readonly key?: string;
	readonly properties?: Readonly<Record<string, string>>;
	readonly eventTime?: number;
}

/** A broker for the port 6650 that knows just what the client asks for. */
export class FakePulsar extends FakeHost {
	/** Whole names of topics and partitions. */
	readonly topics = new Map<string, Entry[]>();
	/** How many partitions a topic has. */
	readonly partitions = new Map<string, number>();
	/** Names of the readers and producers that are there. */
	readonly guests = new Set<string>();
	/** Only a client with this token may do anything. */
	token: string | undefined;
	/** Entries that are not taken in. */
	refuses = 0;
	readonly #ends = new Set<Connection>();
	readonly #consumers = new Set<Consumer>();
	/** Where a subscription goes on after a seek. */
	readonly #places = new Map<string, number>();

	constructor() {
		super(6650);
	}

	entriesOf(topic: string): Entry[] {
		const found = this.topics.get(topic) ?? [];
		this.topics.set(topic, found);
		return found;
	}

	/** Puts messages into a topic, as one batch. */
	put(topic: string, ...messages: readonly Sent[]): void {
		const output = new BigEndianWriter(64);
		for (const { payload, key, properties = {}, eventTime } of messages) {
			const pairs = Object.entries(properties).map(([name, value]) => ({ key: name, value }));
			addToBatch(output, { key, properties: pairs, eventTime, payloadSize: payload.length }, stringToBytes(payload));
		}
		const entries = this.entriesOf(topic);
		const metadata = {
			producerName: "p",
			sequenceId: 0,
			publishTime: 1_700_000_000_000 + entries.length * 1000,
			messagesInBatch: messages.length,
		};
		const input = new BigEndianReader(sendFrame({ producerId: 0, sequenceId: 0 }, metadata, output.view()));
		input.int32();
		readCommand(input);
		this.#keep(entries, input);
	}

	/** The payloads of a topic. Only for those that did not come in batches. */
	payloadsOf(topic: string): string[] {
		return this.entriesOf(topic).map(({ content }) => bytesToString(readContent(new BigEndianReader(content)).payload));
	}

	#keep(entries: Entry[], input: BigEndianReader): void {
		const content = input.bytes.slice(input.position);
		const { metadata } = readContent(input);
		entries.push({ content, metadata, index: (entries.at(-1)?.index ?? -1) + (metadata.messagesInBatch ?? 1) });
		for (const consumer of this.#consumers) if (consumer.entries === entries) this.#give(consumer);
	}

	/** Every client has to connect again. */
	breakAll(): void {
		for (const end of this.#ends) end.close();
	}

	protected override async serve(connection: Connection): Promise<void> {
		this.#ends.add(connection);
		const wire = new Wire(connection);
		const producers = new Map<number, Entry[]>();
		const consumers = new Map<number, Consumer>();
		const names = new Map<string, string>();
		const send: Send = (name, body) => void connection.write(commandFrame(name, body));
		try {
			for (;;) {
				const size = new BigEndianReader(await wire.take(4)).int32();
				const input = new BigEndianReader(await wire.take(size));
				const command = readCommand(input);
				if (command) this.#answer(command, input, send, connection, { producers, consumers, names });
			}
		} finally {
			this.#ends.delete(connection);
			for (const name of names.values()) this.guests.delete(name);
			for (const consumer of consumers.values()) this.#consumers.delete(consumer);
		}
	}

	#answer({ name, body }: Command, input: BigEndianReader, send: Send, connection: Connection, state: State): void {
		const { producers, consumers, names } = state;
		switch (name) {
			case "connect":
				if (this.token !== undefined && bytesToString(body.authData ?? new Uint8Array()) !== this.token) {
					send("error", { requestId: 0, error: authenticationError, message: "Failed to authenticate" });
				} else send("connected", { serverVersion: "fake", protocolVersion: 19, maxMessageSize: 5 << 20 });
				return;
			case "partitions":
				if (body.topic!.includes("/nowhere/")) {
					send("partitionsAnswer", { requestId: body.requestId, response: 1, error: topicNotFound, message: "Not there" });
				} else send("partitionsAnswer", { requestId: body.requestId, response: 0, partitions: this.partitions.get(body.topic!) ?? 0 });
				return;
			case "lookup":
				send("lookupAnswer", { requestId: body.requestId, response: 1, url: "pulsar://localhost:6650", authoritative: true });
				return;
			case "producer":
				producers.set(body.producerId!, this.entriesOf(body.topic!));
				names.set(`p${body.producerId}`, body.name!);
				this.guests.add(body.name!);
				send("producerSuccess", { requestId: body.requestId, name: body.name, isReady: true });
				return;
			case "send": {
				const { producerId, sequenceId } = body;
				const entries = producers.get(producerId!)!;
				if (this.refuses > 0) {
					this.refuses--;
					send("sendError", { producerId, sequenceId, error: notAllowed, message: "Not allowed" });
					return;
				}
				this.#keep(entries, input);
				send("sendReceipt", { producerId, sequenceId, id: { ledger, entry: BigInt(entries.length - 1) } });
				return;
			}
			case "subscribe": {
				const entries = this.entriesOf(body.topic!);
				const partition = Number(/-partition-(\d+)$/.exec(body.topic!)?.[1] ?? -1);
				const { entry = -1n, batchIndex = -1 } = body.start ?? {};
				const isEnd = entry > BigInt(entries.length);
				const wanted = Number(entry) + (batchIndex >= 0 && entry >= 0n ? 0 : 1);
				const next = this.#places.get(body.subscription!) ?? (isEnd ? entries.length : Math.max(wanted, 0));
				const consumer = {
					id: body.consumerId!,
					connection,
					entries,
					partition,
					next,
					done: next - 1,
					permits: 0,
					subscription: body.subscription!,
				};
				consumers.set(consumer.id, consumer);
				this.#consumers.add(consumer);
				names.set(`c${body.consumerId}`, body.consumerName!);
				this.guests.add(body.consumerName!);
				send("success", { requestId: body.requestId });
				return;
			}
			case "flow": {
				const consumer = consumers.get(body.consumerId!)!;
				consumer.permits += body.permits!;
				this.#give(consumer);
				return;
			}
			case "ack":
				consumers.get(body.consumerId!)!.done = Number(body.ids![0]!.entry);
				return;
			case "seek": {
				const consumer = consumers.get(body.consumerId!)!;
				const { entries, subscription } = consumer;
				const first = entries.findIndex(({ metadata }) => metadata.publishTime! >= body.publishTime!);
				this.#places.set(subscription, first < 0 ? entries.length : first);
				consumers.delete(consumer.id);
				this.#consumers.delete(consumer);
				send("success", { requestId: body.requestId });
				return;
			}
			case "lastMessageId": {
				const { entries, done } = consumers.get(body.consumerId!)!;
				const { messagesInBatch } = entries.at(-1)?.metadata ?? {};
				send("lastMessageIdAnswer", {
					requestId: body.requestId,
					id: { ledger, entry: BigInt(entries.length - 1), batchIndex: messagesInBatch === undefined ? -1 : messagesInBatch - 1 },
					deletedUpTo: { ledger, entry: BigInt(done) },
				});
				return;
			}
			case "closeProducer":
			case "closeConsumer": {
				const key = "producerId" in body ? `p${body.producerId}` : `c${(body as { consumerId?: number }).consumerId}`;
				this.guests.delete(names.get(key)!);
				names.delete(key);
				send("success", { requestId: body.requestId });
				return;
			}
		}
	}

	/** Gives a consumer all that it has room for. */
	#give(consumer: Consumer): void {
		while (consumer.permits > 0 && consumer.next < consumer.entries.length) {
			const { content, metadata, index } = consumer.entries[consumer.next]!;
			const output = new BigEndianWriter(content.length + 64);
			output.append(
				commandFrame("message", { consumerId: consumer.id, id: { ledger, entry: BigInt(consumer.next), partition: consumer.partition } }),
			);
			output.i16(brokerMetadataMagic);
			const broker = new BigEndianWriter(16);
			broker.varUInt(16);
			broker.varUInt(index);
			output.int32(broker.length);
			output.append(broker.view());
			output.append(content);
			output.setInt32(0, output.length - 4);
			void consumer.connection.write(output.view());
			consumer.next++;
			consumer.permits -= metadata.messagesInBatch ?? 1;
		}
	}
}

type Send = <Name extends Command["name"]>(name: Name, body: Extract<Command, { name: Name }>["body"]) => void;

interface State {
	readonly producers: Map<number, Entry[]>;
	readonly consumers: Map<number, Consumer>;
	readonly names: Map<string, string>;
}
