import { bytesToString } from "../../common/bstr.ts";
import { BigEndianReader, BigEndianWriter } from "../big-endian.ts";
import type { AbortedTransaction } from "./records.ts";

/** The requests to a broker that a client for reading and writing needs, and their answers. */

/** Number of each request, and the newest version of it that is known here. All are from before the compact encodings. */
export const apis = {
	produce: { key: 0, newest: 7 },
	fetch: { key: 1, newest: 11 },
	listOffsets: { key: 2, newest: 5 },
	metadata: { key: 3, newest: 7 },
	saslHandshake: { key: 17, newest: 1 },
	apiVersions: { key: 18, newest: 0 },
	initProducerId: { key: 22, newest: 1 },
	saslAuthenticate: { key: 36, newest: 0 },
} as const;

export type ApiName = keyof typeof apis;

class Writer extends BigEndianWriter {
	name(text: string | undefined): void {
		if (text === undefined) this.i16(-1);
		else {
			this.i16(text.length);
			this.text(text);
		}
	}

	block(bytes: Uint8Array): void {
		this.int32(bytes.length);
		this.append(bytes);
	}

	list<Item>(items: readonly Item[], write: (item: Item) => void): void {
		this.int32(items.length);
		for (const item of items) write(item);
	}
}

export class Reader extends BigEndianReader {
	name(): string {
		return this.nullableName() ?? "";
	}

	nullableName(): string | undefined {
		const size = this.i16();
		return size < 0 ? undefined : this.text(size);
	}

	block(): Uint8Array {
		const size = this.int32();
		return size < 0 ? new Uint8Array() : this.take(size);
	}

	list<Item>(read: () => Item): Item[] {
		const items: Item[] = [];
		for (let count = this.int32(); count > 0; count--) items.push(read());
		return items;
	}
}

/** A request with its header. The first four bytes are its length. */
export function writeRequest(api: ApiName, version: number, id: number, client: string, body: (output: Writer) => void): Uint8Array {
	const output = new Writer(256);
	output.int32(0);
	output.i16(apis[api].key);
	output.i16(version);
	output.int32(id);
	output.name(client);
	body(output);
	output.setInt32(0, output.length - 4);
	return output.view();
}

/** The newest version of each request that a broker knows, by number. */
export function readApiVersions(input: Reader): {
	readonly error: number;
	readonly versions: ReadonlyMap<number, readonly [number, number]>;
} {
	const error = input.i16();
	return { error, versions: new Map(input.list(() => [input.i16(), [input.i16(), input.i16()] as const] as const)) };
}

export interface PartitionFacts {
	readonly partition: number;
	readonly error: number;
	/** Number of the broker, or -1. */
	readonly leader: number;
}

export interface ClusterFacts {
	readonly brokers: readonly { readonly id: number; readonly host: string; readonly port: number }[];
	readonly topics: readonly { readonly name: string; readonly error: number; readonly partitions: readonly PartitionFacts[] }[];
}

export const writeMetadata =
	(topics: readonly string[], canCreate: boolean) =>
	(output: Writer): void => {
		output.list(topics, (topic) => output.name(topic));
		output.u8(canCreate ? 1 : 0);
	};

export function readMetadata(input: Reader, version: number): ClusterFacts {
	input.int32();
	const brokers = input.list(() => {
		const broker = { id: input.int32(), host: input.name(), port: input.int32() };
		input.nullableName();
		return broker;
	});
	input.nullableName();
	input.int32();
	const topics = input.list(() => {
		const error = input.i16();
		const name = input.name();
		input.u8();
		const partitions = input.list(() => {
			const facts = { error: input.i16(), partition: input.int32(), leader: input.int32() };
			if (version >= 7) input.int32();
			input.list(() => input.int32());
			input.list(() => input.int32());
			if (version >= 5) input.list(() => input.int32());
			return facts;
		});
		return { name, error, partitions: partitions.sort((a, b) => a.partition - b.partition) };
	});
	return { brokers, topics };
}

/** Times that stand for the ends of a partition. */
export const EARLIEST = -2;
export const LATEST = -1;

export interface OffsetQuery {
	readonly partition: number;
	/** Milliseconds since 1970: asks for the first message that is not older. */
	readonly time: number;
}

export const writeListOffsets =
	(version: number, topic: string, queries: readonly OffsetQuery[], isolation: number) =>
	(output: Writer): void => {
		output.int32(-1);
		if (version >= 2) output.u8(isolation);
		output.list([topic], (name) => {
			output.name(name);
			output.list(queries, ({ partition, time }) => {
				output.int32(partition);
				if (version >= 4) output.int32(-1);
				output.int64(time);
			});
		});
	};

export interface OffsetFacts {
	readonly partition: number;
	readonly error: number;
	/** -1 if there is no such message. */
	readonly offset: number;
}

export function readListOffsets(input: Reader, version: number): OffsetFacts[] {
	if (version >= 2) input.int32();
	return input
		.list(() => {
			input.name();
			return input.list(() => {
				const facts = { partition: input.int32(), error: input.i16(), time: input.int64(), offset: input.int64() };
				if (version >= 4) input.int32();
				return facts;
			});
		})
		.flat();
}

export interface FetchTarget {
	readonly topic: string;
	readonly partition: number;
	readonly offset: number;
	readonly maxBytes: number;
}

export interface FetchOptions {
	readonly maxWait: number;
	readonly minBytes: number;
	readonly maxBytes: number;
	readonly isolation: number;
	readonly rack: string;
}

function byTopic<Item extends { readonly topic: string }>(items: readonly Item[]): [string, Item[]][] {
	const topics = new Map<string, Item[]>();
	for (const item of items) {
		const known = topics.get(item.topic);
		if (known) known.push(item);
		else topics.set(item.topic, [item]);
	}
	return [...topics];
}

export const writeFetch =
	(version: number, targets: readonly FetchTarget[], { maxWait, minBytes, maxBytes, isolation, rack }: FetchOptions) =>
	(output: Writer): void => {
		output.int32(-1);
		output.int32(maxWait);
		output.int32(minBytes);
		output.int32(maxBytes);
		output.u8(isolation);
		if (version >= 7) {
			// No session: each request says all.
			output.int32(0);
			output.int32(-1);
		}
		output.list(byTopic(targets), ([topic, partitions]) => {
			output.name(topic);
			output.list(partitions, (target) => {
				output.int32(target.partition);
				if (version >= 9) output.int32(-1);
				output.int64(target.offset);
				if (version >= 5) output.int64(-1);
				output.int32(target.maxBytes);
			});
		});
		if (version >= 7) output.int32(0);
		if (version >= 11) output.name(rack);
	};

export interface FetchedPartition {
	readonly topic: string;
	readonly partition: number;
	readonly error: number;
	/** The first offset that there is, or -1 if the broker does not tell it. */
	readonly low: number;
	/** The offset that the next message will get. */
	readonly end: number;
	/** The same without transactions that are not over. */
	readonly stable: number;
	readonly aborted: readonly AbortedTransaction[];
	/** A replica that is nearer than the leader, or -1. */
	readonly preferredReplica: number;
	readonly records: Uint8Array;
}

export function readFetch(input: Reader, version: number): { readonly error: number; readonly partitions: readonly FetchedPartition[] } {
	input.int32();
	const error = version >= 7 ? input.i16() : 0;
	if (version >= 7) input.int32();
	const partitions = input
		.list(() => {
			const topic = input.name();
			return input.list((): FetchedPartition => {
				const partition = input.int32();
				const own = input.i16();
				const end = input.int64();
				const stable = input.int64();
				const low = version >= 5 ? input.int64() : -1;
				const aborted = input.list(() => ({ producerId: input.int64(), firstOffset: input.int64() }));
				const preferredReplica = version >= 11 ? input.int32() : -1;
				return { topic, partition, error: own, low, end, stable, aborted, preferredReplica, records: input.block() };
			});
		})
		.flat();
	return { error, partitions };
}

export const writeInitProducer =
	(transactionTimeout: number) =>
	(output: Writer): void => {
		output.name(undefined);
		output.int32(transactionTimeout);
	};

export function readInitProducer(input: Reader): { readonly error: number; readonly producerId: number; readonly epoch: number } {
	input.int32();
	return { error: input.i16(), producerId: input.int64(), epoch: input.i16() };
}

export interface ProduceTarget {
	readonly topic: string;
	readonly partition: number;
	readonly batch: Uint8Array;
}

export const writeProduce =
	(targets: readonly ProduceTarget[], { acks, timeout }: { readonly acks: number; readonly timeout: number }) =>
	(output: Writer): void => {
		output.name(undefined);
		output.i16(acks);
		output.int32(timeout);
		output.list(byTopic(targets), ([topic, partitions]) => {
			output.name(topic);
			output.list(partitions, ({ partition, batch }) => {
				output.int32(partition);
				output.block(batch);
			});
		});
	};

export interface ProducedPartition {
	readonly topic: string;
	readonly partition: number;
	readonly error: number;
	/** Offset of the first message of the batch. */
	readonly offset: number;
}

export function readProduce(input: Reader, version: number): ProducedPartition[] {
	return input
		.list(() => {
			const topic = input.name();
			return input.list(() => {
				const facts = { topic, partition: input.int32(), error: input.i16(), offset: input.int64() };
				input.int64();
				if (version >= 5) input.int64();
				return facts;
			});
		})
		.flat();
}

export function readSaslHandshake(input: Reader): { readonly error: number; readonly mechanisms: readonly string[] } {
	return { error: input.i16(), mechanisms: input.list(() => input.name()) };
}

export const writeSasl =
	(bytes: Uint8Array) =>
	(output: Writer): void =>
		output.block(bytes);

export function readSasl(input: Reader): { readonly error: number; readonly message: string | undefined; readonly answer: string } {
	return { error: input.i16(), message: input.nullableName(), answer: bytesToString(input.block()) };
}
