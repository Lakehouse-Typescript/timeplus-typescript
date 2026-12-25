import { type Column, type ColumnMap, ColumnNullable, ColumnString, ColumnVector } from "../../../columns/index.ts";
import { Block, type Header, type NameAndType } from "../../../common/block.ts";
import { stringToBytes } from "../../../common/bstr.ts";
import { DbError } from "../../../common/errors.ts";
import { unorderedStrings } from "../../../common/unordered.ts";
import { errorCode, errorName, errorText, KafkaError } from "../../../connectors/kafka/errors.ts";
import type { KafkaProducer } from "../../../connectors/kafka/producer.ts";
import type { MessageHeader } from "../../../connectors/kafka/records.ts";
import { sleep } from "../../../connectors/timing.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import type { Chunk } from "../../../processors/chunk.ts";
import type { DataType } from "../../../types/index.ts";
import type { Sharding } from "../../stream/sharding.ts";
import type { Sink } from "../../table.ts";
import { messageHeaders, messageKey, messageTime } from "../facts.ts";
import { MessageOutput } from "../message-output.ts";
import type { Traffic } from "../stream.ts";
import { codeOf } from "./errors.ts";

export interface KafkaSinkOptions {
	readonly header: Header;
	readonly producer: KafkaProducer;
	/** The stream is gone, and the client with it. */
	readonly isStopped: () => boolean;
	readonly format: string;
	readonly settings: ConstructorParameters<typeof MessageOutput>[2];
	readonly context: QueryContext;
	readonly oneMessagePerRow: boolean;
	readonly partitions: number;
	/** Asks again how many partitions there are, after so many milliseconds. */
	readonly refresh?: { readonly interval: number; count(): Promise<number> } | undefined;
	/** Which partition rows go to if an expression says that. */
	readonly sharding?: ((partitions: number) => Sharding) | undefined;
	readonly traffic: Traffic;
	readonly log: (level: "error" | "warning" | "information", message: string) => void;
}

/** What `flush` waits for at least when a query is over. */
const leastPatience = 15_000;

const noBytes = new Uint8Array();

/** The bytes of a key: numbers have the highest byte first. */
function keyReader(column: Column, type: DataType): (row: number) => Uint8Array {
	if (column instanceof ColumnNullable) {
		const own = keyReader(column.nested, type);
		return (row) => (column.isNullAt(row) ? noBytes : own(row));
	}
	if (column instanceof ColumnString) return (row) => column.chars.subarray(column.offsets[row]!, column.offsets[row + 1]!);
	if (column instanceof ColumnVector) {
		const { data } = column;
		const size = data.BYTES_PER_ELEMENT;
		const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		return (row) => bytes.slice(row * size, (row + 1) * size).reverse();
	}
	return (row) => stringToBytes(column.get(row) as string);
}

/** The headers of each row. If a name comes twice, the first one counts. */
function headerReader(column: Column): (row: number) => MessageHeader[] {
	const { offsets, keys, values } = column as ColumnMap;
	return (row) => {
		const found = new Map<string, string>();
		for (let i = offsets[row]!; i < offsets[row + 1]!; i++) {
			const name = keys.get(i) as string;
			if (!found.has(name)) found.set(name, values.get(i) as string);
		}
		if (found.size === 0) return [];
		const names = unorderedStrings([...found.keys()], offsets[row + 1]! - offsets[row]!);
		return names.map((name) => ({ name: stringToBytes(name), value: stringToBytes(found.get(name)!) }));
	};
}

/** Sends the rows of queries to a topic. */
export class KafkaSink implements Sink {
	readonly header: Header;
	readonly #options: KafkaSinkOptions;
	readonly #output: MessageOutput;
	readonly #key: NameAndType | undefined;
	#partitions: number;
	#sharding: Sharding | undefined;
	#refreshed = Date.now();
	#hasEnded = false;

	constructor(options: KafkaSinkOptions) {
		const { header, format, settings, context, oneMessagePerRow, partitions, sharding } = options;
		this.header = header;
		this.#options = options;
		this.#partitions = partitions;
		this.#sharding = sharding?.(partitions);
		this.#key = header.find(({ name }) => name === messageKey);
		const special = new Set([messageKey, messageTime, messageHeaders]);
		const content = header.filter(({ name }) => !special.has(name));
		this.#output = new MessageOutput(content, format, settings, {
			rows: oneMessagePerRow ? 1 : context.settings.number("max_insert_block_size"),
			bytes: context.settings.number("kafka_max_message_size"),
		});
	}

	async write({ columns, rows }: Chunk): Promise<void> {
		if (rows === 0) return;
		if (this.#hasEnded || this.#options.isStopped()) {
			const text = "KafkaSink cannot consume data because producer has stopped, likely the underlying external stream is gone";
			throw new DbError("KAFKA_PRODUCER_STOPPED", text);
		}
		const block = new Block(
			this.header.map((column, i) => ({ ...column, column: columns[i]!.full() })),
			rows,
		);
		if (!this.#key) await this.#refresh();
		const sharding = this.#key || this.#partitions === 1 ? undefined : this.#sharding;
		if (!sharding) {
			await this.#send(block);
			return;
		}
		for (const { shard, block: part } of sharding.split(block, { rows: Number.POSITIVE_INFINITY, bytes: Number.POSITIVE_INFINITY })) {
			await this.#send(part, shard);
		}
	}

	/** Topics can get more partitions while a query runs that does not end. */
	async #refresh(): Promise<void> {
		const { refresh, sharding, log } = this.#options;
		if (!refresh || Date.now() - this.#refreshed <= refresh.interval) return;
		try {
			const count = await refresh.count();
			if (count !== this.#partitions) this.#sharding = sharding?.(count);
			this.#partitions = count;
		} catch (error) {
			log("warning", `Failed to describe topic, error code: ${(error as Error).message}`);
		}
		this.#refreshed = Date.now();
	}

	async #send(block: Block, partition?: number): Promise<void> {
		const { producer, traffic } = this.#options;
		const key = this.#key && keyReader(block.find(messageKey)!.column, this.#key.type);
		const headers = block.find(messageHeaders);
		const headersOf = headers && headerReader(headers.column);
		let row = 0;
		await this.#output.write(block, (message) => {
			const place = row++;
			const own = key?.(place);
			try {
				const full = producer.send(partition ?? producer.partitionOf(own, this.#partitions), Date.now(), own, message, headersOf?.(place));
				traffic.writtenBytes += message.length;
				traffic.writtenRows++;
				return full;
			} catch (error) {
				if (!(error instanceof KafkaError)) throw error;
				traffic.writtenFailed++;
				const text = `Failed to produce message: ${errorText(error.code)}`;
				throw new DbError("CANNOT_WRITE_TO_KAFKA", `error_code=${error.code} error_name=${errorName(error.code)} error=${text}`);
			}
		});
	}

	#checkFailures(): void {
		const { producer } = this.#options;
		const { lastError, failed } = producer;
		if (!lastError) return;
		throw new DbError(codeOf(lastError), `Failed to send messages, error_count=${failed} last_error=${errorText(lastError.code)}`);
	}

	/** Waits until the broker has everything. */
	async flush(): Promise<void> {
		const { producer, context } = this.#options;
		const patience = context.settings.number("insert_timeout_ms");
		const end = Date.now() + patience;
		for (;;) {
			this.#checkFailures();
			if (producer.outstanding === 0) break;
			const rest = end - Date.now();
			if (rest <= 0) throw new DbError("TIMEOUT_EXCEEDED", `Checkpoint timed out, outstanding=${producer.outstanding}`);
			await producer.flush(rest);
			if (producer.outstanding > 0) await sleep(1);
		}
		producer.forgetFailures();
	}

	async finish(): Promise<void> {
		if (this.#hasEnded) return;
		this.#hasEnded = true;
		const { producer, context, log } = this.#options;
		if (producer.outstanding > 0 && !(await producer.flush(Math.max(context.settings.number("insert_timeout_ms"), leastPatience)))) {
			log("error", `Failed to flush kafka producer, error=${errorText(errorCode("_TIMED_OUT"))}`);
		}
		const { lastError, outstanding } = producer;
		if (lastError) log("error", `Failed to send messages, last_seen_error=${errorText(lastError.code)}`);
		if (outstanding > 0) log("error", `Not all messages are sent successfully, ${outstanding} are missing`);
		producer.close();
	}

	abort(): void {
		void this.finish();
	}
}
