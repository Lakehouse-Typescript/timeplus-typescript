import type { Column } from "../../../columns/index.ts";
import type { Header, NameAndType } from "../../../common/block.ts";
import { bytesToString } from "../../../common/bstr.ts";
import type { ByteReader, ByteWriter } from "../../../common/bytes.ts";
import { DbError } from "../../../common/errors.ts";
import type { KafkaConsumer, PartitionQueue } from "../../../connectors/kafka/consumer.ts";
import { errorText, KafkaError } from "../../../connectors/kafka/errors.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { Chunk } from "../../../processors/chunk.ts";
import type { Next } from "../../../processors/operator.ts";
import { type SequenceRange, type SourceFacts, StreamingSource } from "../../../processors/streaming-source.ts";
import type { ColumnsDescription } from "../../columns.ts";
import { MessageParser, type MessageRows } from "../messages.ts";
import type { Traffic } from "../stream.ts";
import type { AvroKeys } from "./avro-keys.ts";
import { factColumn, keyCheck, MessageList, messageFacts, messageHeaders, messageKey, messageTime } from "./facts.ts";

/** What a query reads from a topic: which columns come from the content of messages, and which say something about them. */
export interface TopicColumns {
	readonly header: Header;
	/** Columns of {@link header} that are in the content; or another one, if there is none, to know the number of rows. */
	readonly content: Header;
	/** Names of all columns that are in the content. */
	readonly names: readonly string[];
	/** Columns that are not in the content. */
	readonly facts: readonly NameAndType[];
}

const fromMessage: ReadonlySet<string> = new Set([messageKey, messageHeaders, messageTime]);
const factNames: ReadonlySet<string> = new Set(messageFacts.map(({ name }) => name));

export function topicColumns(header: Header, columns: ColumnsDescription): TopicColumns {
	const isFact = ({ name }: NameAndType): boolean => fromMessage.has(name) || (factNames.has(name) && !columns.has(name));
	const facts = header.filter(isFact);
	const content = header.filter((column) => !isFact(column));
	if (content.length === 0) {
		const first = Array.from(columns).find(({ defaultKind }) => !defaultKind);
		if (!first) throw new DbError("LOGICAL_ERROR", "There is no column to read");
		content.push({ name: first.name, type: first.type });
	}
	const names = columns.physical.map(({ name }) => name).filter((name) => !fromMessage.has(name));
	return { header, content, names, facts };
}

export interface KafkaSourceOptions {
	readonly topic: string;
	readonly partition: number;
	readonly columns: TopicColumns;
	readonly format: string;
	readonly settings: ConstructorParameters<typeof MessageParser>[0]["settings"];
	readonly context: QueryContext;
	readonly consumer: () => KafkaConsumer;
	/** A consumer besides the one that the sources of the query share. */
	readonly newConsumer: () => KafkaConsumer;
	/** Called when nothing more is read. */
	readonly release: () => void;
	/** The first offset, or -2 for the first one that there is. */
	readonly start: number;
	/** The offset where a query ends that does not wait for more. */
	readonly end?: number | undefined;
	/** The offset of the next message when the query was started, if it only wants new ones. */
	readonly latest?: number | undefined;
	readonly traffic: Traffic;
	/** For keys that are not texts or numbers. */
	readonly avroKeys?: AvroKeys | undefined;
	readonly watermarks: (partition: number) => Promise<{ readonly low: number; readonly high: number }>;
	readonly log: (level: "error" | "warning" | "information", message: string) => void;
}

const none: SequenceRange = { start: -1, end: -1 };
/** Milliseconds to wait at least for messages that are known to be there. */
const patience = 2000;

/** Reads a partition of a topic. */
export class KafkaSource extends StreamingSource {
	readonly name = "KafkaSource";
	readonly #options: KafkaSourceOptions;
	readonly #parser: MessageParser;
	readonly #facts: readonly (((list: MessageList) => Column) | undefined)[];
	readonly #batchCount: number;
	readonly #timeout: number;
	readonly #ignoresErrors: boolean;
	#queue: PartitionQueue | undefined;
	#offset: number;
	#hasEnded: boolean;
	#processed: number;
	#given: SequenceRange = none;
	#givenTime = 0;
	#leftOut: readonly SequenceRange[] = [];
	/** The messages that are read now. */
	#list: MessageList | undefined;

	constructor(options: KafkaSourceOptions) {
		super(options.columns.header);
		const { columns, format, settings, context, start, end, latest, avroKeys, log } = options;
		const decodeKey = avroKeys && ((key: Uint8Array) => avroKeys.decode(key));
		this.#options = options;
		this.#offset = start;
		this.#hasEnded = end !== undefined && start === end;
		this.#processed = start > 0 ? start - 1 : -1;
		if (latest !== undefined && latest > 0) this.#processed = latest - 1;
		this.#batchCount = context.settings.number("record_consume_batch_count") || 1000;
		this.#timeout = context.settings.number("record_consume_timeout_ms") || 100;
		this.#ignoresErrors =
			context.settings.bool("input_format_ignore_parsing_errors") || settings.settings.bool("input_format_ignore_parsing_errors");
		const own = new Set(columns.facts);
		this.#facts = columns.header.map((column) => (own.has(column) ? factColumn(column.name, column.type, decodeKey) : undefined));
		const key = columns.facts.find(({ name }) => name === messageKey);
		const check = key && keyCheck(key.type, decodeKey);
		this.#parser = new MessageParser({
			format,
			settings,
			context,
			header: columns.content,
			names: columns.names,
			countsRows: columns.facts.length > 0,
			check: check && ((message) => check(this.#list!, message)),
			onError: (message, error) => this.#refuse(message, error),
			log: (message) => log("warning", `${this.#place}: ${message}`),
		});
	}

	get #place(): string {
		const { topic, partition } = this.#options;
		return `topic=${topic} partition=${partition}`;
	}

	override get position(): number {
		return this.#processed;
	}

	override get firstAvailable(): number {
		return this.#queue?.low ?? -1;
	}

	override get facts(): SourceFacts {
		const { topic, partition } = this.#options;
		const { low = -1, high = -1 } = this.#queue ?? {};
		return {
			...super.facts,
			description: `topic=${topic},partition=${partition}`,
			processed: this.#given,
			processedTime: this.#givenTime,
			available: high < 0 ? none : { start: low, end: Math.max(low, high - 1) },
		};
	}

	override leaveOut(ranges: readonly SequenceRange[]): void {
		this.#leftOut = ranges;
	}

	override restartAt(sn: number): void {
		if (sn < 0 || sn === this.#offset) return;
		this.#offset = sn;
		this.#processed = sn - 1;
		this.#hasEnded = this.#options.end === sn;
		this.#queue?.seek(sn);
	}

	#refuse(message: number, error: DbError): void {
		const { traffic, log } = this.#options;
		const [{ offsets }, row] = this.#list!.at(message);
		const place = `Failed to parse message ${this.#place} offset=${offsets[row]!}`;
		traffic.readFailed++;
		if (!this.#ignoresErrors) throw error.addMessage(place);
		log("error", `${place} error=${error.message}`);
	}

	protected override read(): Next {
		if (this.#hasEnded) return undefined;
		return this.#take();
	}

	async #take(): Promise<Chunk | undefined> {
		const { avroKeys, partition, consumer, topic, traffic } = this.#options;
		this.#queue ??= consumer().start(partition, this.#offset);
		const queue = this.#queue;
		await queue.wait(this.#timeout);
		let list: MessageList;
		try {
			list = this.#wanted(new MessageList(queue.take(this.#batchCount), partition));
		} catch (error) {
			if (!(error instanceof KafkaError)) throw error;
			traffic.readFailed++;
			const what = `error_code= error_code_msg='${errorText(error.code)}' error_msg='${error.message}'`;
			throw new DbError("CANNOT_RECEIVE_MESSAGE", `Failed to consume message from kafka topic=${topic} partition=${partition} ${what}`);
		}
		const { end } = this.#options;
		// The last offsets may be those of messages that nobody gets to see.
		if (list.count === 0) {
			if (end !== undefined && queue.count === 0 && queue.offset >= end) this.#hasEnded = true;
			return this.#hasEnded ? undefined : this.silence();
		}
		this.#list = list;
		if (avroKeys && this.#options.columns.facts.some(({ name }) => name === messageKey)) await avroKeys.prepare(list);
		const [first] = list.at(0);
		const [last, lastRow] = list.at(list.count - 1);
		const range = { start: first.offsets[list.ranges[0]!.start]!, end: last.offsets[lastRow]! };
		const payloads = list.payloads;
		const rows = await this.#parser.parse(payloads);
		this.#given = range;
		this.#givenTime = last.times[lastRow]! > 0 ? last.times[lastRow]! : this.#givenTime;
		this.#processed = range.end;
		if (end !== undefined && range.end >= end - 1) this.#hasEnded = true;
		for (const { length } of payloads) traffic.readBytes += length;
		traffic.readRows += rows.block.rows;
		if (rows.block.rows === 0) return this.silence();
		return this.#chunk(rows, list);
	}

	/** The messages from the first offset on, without those that must not be given. */
	#wanted(list: MessageList): MessageList {
		const { partition } = this.#options;
		const isWanted = (offset: number): boolean =>
			offset >= this.#offset && !this.#leftOut.some(({ start, end }) => offset >= start && offset <= end);
		let isAll = true;
		list.each(({ offsets }, row) => {
			isAll &&= isWanted(offsets[row]!);
		});
		if (isAll) return list;
		const ranges = list.ranges.flatMap(({ messages, start, end }) => {
			const found = [];
			for (let row = start; row < end; row++) {
				if (isWanted(messages.offsets[row]!)) found.push({ messages, start: row, end: row + 1 });
				else this.#processed = messages.offsets[row]!;
			}
			return found;
		});
		return new MessageList(ranges, partition);
	}

	#chunk({ block, offsets }: MessageRows, list: MessageList): Chunk {
		const isPlain = !offsets || (block.rows === list.count && offsets.every((start, i) => start === i));
		const columns = this.header.map(({ name }, i) => {
			const fact = this.#facts[i]?.(list);
			if (!fact) return block.find(name)!.column;
			return isPlain ? fact : fact.replicate(offsets);
		});
		return new Chunk(columns, block.rows);
	}

	/** The content of messages that are read once more. */
	override async rawRecords({ start, end }: SequenceRange): Promise<readonly string[]> {
		const { watermarks, partition } = this.#options;
		const { low, high } = await watermarks(partition);
		if (low < 0 || high < 0) return [];
		if (end < low) return [`Messages at offsets range (${start}, ${end}) were gone`];
		return this.#readAgain(Math.max(start, low), Math.min(end, high));
	}

	async #readAgain(start: number, end: number): Promise<string[]> {
		const { newConsumer, partition } = this.#options;
		const found: string[] = [];
		if (end < start) return found;
		const consumer = newConsumer();
		const queue = consumer.start(partition, start);
		try {
			for (let next = start; next <= end; ) {
				await queue.wait(Math.max(this.#timeout, patience));
				const list = new MessageList(queue.take(end - next + 1), partition);
				if (list.count === 0) break;
				list.each(({ bytes, values, offsets }, row) => {
					next = offsets[row]! + 1;
					if (next <= end + 1) found.push(bytesToString(bytes, Math.max(0, values[2 * row]!), Math.max(0, values[2 * row + 1]!)));
				});
			}
			return found;
		} finally {
			consumer.close();
		}
	}

	override close(): void {
		if (this.#queue) this.#options.consumer().stop(this.#options.partition);
		this.#options.release();
		super.close();
	}

	protected override save(output: ByteWriter): void {
		const { topic, partition } = this.#options;
		output.string(topic);
		output.i32(partition);
		output.u64(BigInt(this.#processed));
	}

	protected override load(input: ByteReader): void {
		const { topic, partition } = this.#options;
		const [savedTopic, savedPartition] = [input.string(), input.i32()];
		if (savedTopic !== topic || savedPartition !== partition) {
			const text = `recovered=${savedTopic}-${savedPartition}, current=${topic}-${partition}`;
			throw new DbError("RECOVER_CHECKPOINT_FAILED", `Found mismatched kafka topic-partition. ${text}`);
		}
		this.restartAt(Number(input.i64()) + 1);
	}
}
