import { bytesToString } from "../../src/common/bstr.ts";
import type { Address, Connection, Host } from "../../src/connectors/host.ts";
import { ConnectionError } from "../../src/connectors/host.ts";
import { apis, Reader } from "../../src/connectors/kafka/protocol.ts";
import { BatchBuilder, type MessageHeader, readHeaders, readRecords } from "../../src/connectors/kafka/records.ts";
import { BigEndianReader, BigEndianWriter } from "../../src/connectors/big-endian.ts";
import { Wire } from "../../src/connectors/wire.ts";
import { MemoryFiles } from "../../src/storage/files.ts";

/** Two ends of a connection within this process. */
function pipe(): [Connection, Connection] {
	const queues: (Uint8Array | undefined)[][] = [[], []];
	const wake: (() => void)[] = [() => {}, () => {}];
	const end = (own: 0 | 1): Connection => ({
		async write(bytes) {
			queues[1 - own]!.push(bytes.slice());
			wake[1 - own]!();
		},
		async read() {
			while (queues[own]!.length === 0) {
				await new Promise<void>((done) => {
					wake[own] = done;
				});
			}
			return queues[own]![0] && queues[own]!.shift();
		},
		close() {
			for (const side of [0, 1]) {
				queues[side]!.push(undefined);
				wake[side]!();
			}
		},
		startTls: () => Promise.reject(new ConnectionError("tls", "There is no TLS")),
	});
	return [end(0), end(1)];
}

export interface Message {
	readonly key?: string;
	readonly value?: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly time?: number;
}

const encoder = new TextEncoder();
const bytesOf = (text: string | undefined): Uint8Array | undefined => (text === undefined ? undefined : encoder.encode(text));

class Answer extends BigEndianWriter {
	name(text: string): void {
		this.i16(text.length);
		this.text(text);
	}

	list<Item>(items: readonly Item[], write: (item: Item) => void): void {
		this.int32(items.length);
		for (const item of items) write(item);
	}
}

/** A broker with a few topics that knows just what the client asks for. It keeps batches as they come. */
export class FakeKafka implements Host {
	readonly #topics = new Map<string, { batches: Uint8Array[]; end: number; low: number }[]>();
	readonly files = new MemoryFiles();
	readonly environment = {};
	readonly name = "test";
	/** Names of all requests but those of fetches, in their order. */
	readonly requests: string[] = [];

	createTopic(name: string, partitions = 1): void {
		this.#topics.set(
			name,
			Array.from({ length: partitions }, () => ({ batches: [], end: 0, low: 0 })),
		);
	}

	#append(topic: string, partition: number, batch: Uint8Array): number {
		const log = this.#topics.get(topic)![partition]!;
		// A batch gets the offset of its first message in place of the first 8 bytes.
		const own = new BigEndianWriter(batch.length);
		own.int64(log.end);
		own.append(batch.subarray(8));
		const first = log.end;
		log.end += new BigEndianReader(batch, 23).int32() + 1;
		log.batches.push(own.view());
		return first;
	}

	put(topic: string, messages: readonly Message[], partition = 0): void {
		const batch = new BatchBuilder();
		for (const { key, value, headers = {}, time = 1_700_000_000_000 } of messages) {
			const list = Object.entries(headers).map(([name, text]): MessageHeader => ({ name: encoder.encode(name), value: bytesOf(text) }));
			batch.add(time, bytesOf(key), bytesOf(value), list);
		}
		this.#append(topic, partition, batch.finish({ codec: 0, level: 0, producerId: -1, epoch: -1, sequence: -1 }));
	}

	/** All messages of a partition. */
	messages(topic: string, partition = 0): Message[] {
		return this.#topics.get(topic)![partition]!.batches.flatMap((batch) =>
			readRecords(batch, 0).batches.flatMap((messages) =>
				Array.from({ length: messages.count }, (_, row): Message => {
					const text = (places: Int32Array): string | undefined =>
						places[2 * row]! < 0 ? undefined : bytesToString(messages.bytes, places[2 * row]!, places[2 * row + 1]!);
					const [key, value] = [text(messages.keys), text(messages.values)];
					const headers = readHeaders(messages, row).map((header) => [bytesToString(header.name), bytesToString(header.value!)] as const);
					return {
						...(key !== undefined && { key }),
						...(value !== undefined && { value }),
						...(headers.length > 0 && { headers: Object.fromEntries(headers) }),
					};
				}),
			),
		);
	}

	async connect(_address: Address): Promise<Connection> {
		const [near, far] = pipe();
		void this.#serve(far);
		return near;
	}

	async #serve(connection: Connection): Promise<void> {
		const wire = new Wire(connection);
		try {
			for (;;) {
				const size = new Reader(await wire.take(4)).int32();
				const request = new Reader(await wire.take(size));
				const [api, version, id] = [request.i16(), request.i16(), request.int32()];
				request.nullableName();
				const output = new Answer(256);
				output.int32(0);
				output.int32(id);
				await this.#answer(api, version, request, output);
				output.setInt32(0, output.length - 4);
				await wire.write(output.view());
			}
		} catch (error) {
			if (!(error instanceof ConnectionError)) throw error;
		}
	}

	async #answer(api: number, version: number, request: Reader, output: Answer): Promise<void> {
		const known = Object.entries(apis).find(([, { key }]) => key === api)!;
		if (known[0] !== "fetch") this.requests.push(known[0]);
		switch (known[0]) {
			case "apiVersions":
				output.i16(0);
				output.list(Object.values(apis), ({ key, newest }) => {
					output.i16(key);
					output.i16(0);
					output.i16(newest);
				});
				return;
			case "metadata":
				this.#tellTopics(request, output);
				return;
			case "listOffsets":
				this.#tellOffsets(request, output);
				return;
			case "initProducerId":
				output.int32(0);
				output.i16(0);
				output.int64(1);
				output.i16(0);
				return;
			case "produce":
				request.nullableName();
				request.i16();
				request.int32();
				output.list(
					request.list(() => {
						const topic = request.name();
						return { topic, partitions: request.list(() => ({ partition: request.int32(), batch: request.block() })) };
					}),
					({ topic, partitions }) => {
						output.name(topic);
						output.list(partitions, ({ partition, batch }) => {
							output.int32(partition);
							output.i16(0);
							output.int64(this.#append(topic, partition, batch));
							output.int64(-1);
							output.int64(0);
						});
					},
				);
				output.int32(0);
				return;
			case "fetch":
				await this.#fetch(version, request, output);
		}
	}

	#tellTopics(request: Reader, output: Answer): void {
		output.int32(0);
		output.list(["localhost"], (name) => {
			output.int32(1);
			output.name(name);
			output.int32(9092);
			output.i16(-1);
		});
		output.i16(-1);
		output.int32(1);
		output.list(
			request.list(() => request.name()),
			(name) => {
				const topic = this.#topics.get(name);
				output.i16(topic ? 0 : 3);
				output.name(name);
				output.u8(0);
				output.list(topic ?? [], (log) => {
					output.i16(0);
					output.int32(topic!.indexOf(log));
					output.int32(1);
					output.int32(0);
					output.list([1], (id) => output.int32(id));
					output.list([1], (id) => output.int32(id));
					output.list([], () => {});
				});
			},
		);
	}

	#tellOffsets(request: Reader, output: Answer): void {
		request.int32();
		request.u8();
		output.int32(0);
		output.list(
			request.list(() => {
				const topic = request.name();
				return { topic, queries: request.list(() => ({ partition: request.int32(), epoch: request.int32(), time: request.int64() })) };
			}),
			({ topic, queries }) => {
				output.name(topic);
				output.list(queries, ({ partition, time }) => {
					const { low, end, batches } = this.#topics.get(topic)![partition]!;
					const later = batches.flatMap((batch) => {
						const found = readRecords(batch, 0).batches[0]!;
						return [...found.offsets].filter((_, row) => found.times[row]! >= time);
					});
					output.int32(partition);
					output.i16(0);
					output.int64(-1);
					output.int64(time === -2 ? low : time === -1 ? end : (later[0] ?? -1));
					output.int32(0);
				});
			},
		);
	}

	async #fetch(version: number, request: Reader, output: Answer): Promise<void> {
		request.int32();
		const until = Date.now() + Math.min(request.int32(), 20);
		request.int32();
		request.int32();
		request.u8();
		request.int32();
		request.int32();
		const topics = request.list(() => {
			const topic = request.name();
			const partitions = request.list(() => {
				const partition = request.int32();
				if (version >= 9) request.int32();
				const offset = request.int64();
				request.int64();
				request.int32();
				return { partition, offset, log: this.#topics.get(topic)![partition]! };
			});
			return { topic, partitions };
		});
		while (Date.now() < until && !topics.some(({ partitions }) => partitions.some(({ offset, log }) => log.end > offset))) {
			await new Promise((done) => setTimeout(done, 1));
		}
		output.int32(0);
		output.i16(0);
		output.int32(0);
		output.list(topics, ({ topic, partitions }) => {
			output.name(topic);
			output.list(partitions, ({ partition, offset, log }) => {
				const batches = log.batches.filter((batch) => {
					const input = new BigEndianReader(batch);
					const first = input.int64();
					input.position = 23;
					return first + input.int32() >= offset;
				});
				output.int32(partition);
				output.i16(offset > log.end ? 1 : 0);
				output.int64(log.end);
				output.int64(log.end);
				output.int64(log.low);
				output.list([], () => {});
				output.int32(-1);
				output.int32(batches.reduce((size, { length }) => size + length, 0));
				for (const batch of batches) output.append(batch);
			});
		});
	}

	fetchWith(): never {
		throw new Error("There is no HTTP");
	}

	fullPath(path: string): string {
		return path;
	}
}
