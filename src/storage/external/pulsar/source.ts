import { bytesToString } from "../../../common/bstr.ts";
import type { ByteReader, ByteWriter } from "../../../common/bytes.ts";
import type { ErrorCodeName } from "../../../common/error-codes.ts";
import { DbError } from "../../../common/errors.ts";
import type { PulsarClient } from "../../../connectors/pulsar/client.ts";
import { PulsarError } from "../../../connectors/pulsar/errors.ts";
import { compareIds, earliest, type MessageId, type PulsarMessage, showId } from "../../../connectors/pulsar/messages.ts";
import type { PulsarReader } from "../../../connectors/pulsar/reader.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { Chunk } from "../../../processors/chunk.ts";
import type { Next } from "../../../processors/operator.ts";
import { type SequenceRange, type SourceFacts, StreamingSource } from "../../../processors/streaming-source.ts";
import type { FormatSettings } from "../../../serialization/index.ts";
import { checkText, type MessageColumns, messageKey } from "../facts.ts";
import { MessageParser, type MessageRows } from "../messages.ts";
import type { Traffic } from "../stream.ts";
import { factColumn } from "./facts.ts";

/** A place in a topic: how many messages a query has read there, and the last one of them. */
export interface Bookmark {
	readonly count: number;
	readonly id: MessageId;
}

export interface PulsarSourceOptions {
	readonly client: PulsarClient;
	/** The whole name of a topic without partitions, or of a partition. */
	readonly topic: string;
	/** Names the reader for whoever looks at the broker. */
	readonly name: string;
	readonly url: string;
	/** The message before the first one, or milliseconds since 1970. */
	readonly start: MessageId | number;
	/** Ends with the last message that there is when the query starts. */
	readonly isFinite: boolean;
	readonly columns: MessageColumns;
	readonly format: string;
	readonly settings: FormatSettings;
	readonly context: QueryContext;
	readonly traffic: Traffic;
	/** Places that the last query of a view was at, by topic. Numbers alone do not say where to go on. */
	readonly bookmarks: Map<string, readonly Bookmark[]>;
	readonly log: (level: "error" | "warning" | "information", message: string) => void;
}

const nothing: SequenceRange = { start: -1, end: -1 };
/** Milliseconds to wait at least for messages that are known to be there. */
const patience = 5000;

/** The rows of the first `count` messages. */
function firstMessages({ block, offsets }: MessageRows, count: number): MessageRows {
	return offsets ? { block: block.slice(0, offsets[count]!), offsets: offsets.slice(0, count + 1) } : { block: block.slice(0, count) };
}

/** Does something with a reader, and says what it was if that does not work. */
async function attempt<Value>(work: Promise<Value>, code: ErrorCodeName, what: string): Promise<Value> {
	try {
		return await work;
	} catch (error) {
		if (error instanceof PulsarError) throw new DbError(code, `${what}: ${error.result}`, { cause: error });
		throw error;
	}
}

/** Reads a topic without partitions, or a partition. The position is the number of messages that the query has read. */
export class PulsarSource extends StreamingSource {
	readonly name = "PulsarSource";
	/** Only when the reader is there: Proton opens it before the query starts. */
	override isNamedInErrors = false;
	override readonly namesBadRecords = true;
	readonly #options: PulsarSourceOptions;
	readonly #parser: MessageParser;
	readonly #batchCount: number;
	readonly #timeout: number;
	readonly #ignoresErrors: boolean;
	/** Stops right before a message that is wrong, since a view goes on there. Otherwise the rows of the others are given first. */
	readonly #isCareful: boolean;
	#reader: PulsarReader | undefined;
	/** The last message that was read, or the one before the first; unknown if only a time is known. */
	#last: MessageId | undefined;
	/** So many messages were read. Their numbers begin with 0. */
	#count = 0;
	/** Messages with a lower number are not given. */
	#first = 0;
	/** The last message to read. */
	#end: MessageId | undefined;
	#hasEnded = false;
	#quietSince = Date.now();
	#given = nothing;
	#givenTime = 0;
	#leftOut: readonly SequenceRange[] = [];
	/** The messages that were read last. */
	#read: readonly PulsarMessage[] = [];
	/** Those of them that have to be given. */
	#messages: readonly PulsarMessage[] = [];
	/** The first message that is wrong. */
	#failure: { readonly error: DbError; readonly place: number; readonly message: PulsarMessage } | undefined;

	constructor(options: PulsarSourceOptions) {
		super(options.columns.header);
		const { columns, format, settings, context, log, topic } = options;
		this.#options = options;
		const number = (name: string): number => context.settings.number(name);
		this.#batchCount = Math.min(Math.max(number("record_consume_batch_count"), 1), number("max_block_size"));
		this.#timeout = number("record_consume_timeout_ms");
		this.#ignoresErrors =
			context.settings.bool("input_format_ignore_parsing_errors") || settings.settings.bool("input_format_ignore_parsing_errors");
		this.#isCareful = context.session.client.interface === "background";
		const key = columns.facts.find(({ name }) => name === messageKey);
		this.#parser = new MessageParser({
			format,
			settings,
			context,
			header: columns.content,
			names: columns.names,
			countsRows: columns.facts.length > 0,
			check: key && ((message) => checkText(key.type, this.#messages[message]!.key ?? "")),
			onError: (message, error) => this.#refuse(message, error),
			log: (message) => log("warning", `topic=${topic}: ${message}`),
		});
	}

	override get position(): number {
		return this.#count - 1;
	}

	override get facts(): SourceFacts {
		return {
			...super.facts,
			description: `topic=${this.#options.topic}`,
			processed: this.#given,
			processedTime: this.#givenTime,
			available: this.#count === 0 ? nothing : { start: 0, end: this.position },
		};
	}

	override leaveOut(ranges: readonly SequenceRange[]): void {
		this.#leftOut = ranges;
	}

	override restartAt(sn: number): void {
		const known = this.#options.bookmarks.get(this.#options.topic)?.find(({ count }) => count === sn);
		if (known) {
			this.#last = known.id;
			this.#count = known.count;
		} else this.#first = sn;
	}

	override next(): Next {
		// A checkpoint has to know where the reader begins.
		return this.isNamedInErrors ? super.next() : this.open().then(() => super.next());
	}

	override async open(): Promise<void> {
		if (this.isNamedInErrors) return;
		const { client, topic, name, url, isFinite, bookmarks } = this.#options;
		const start = this.#last ?? this.#options.start;
		this.#reader = await attempt(
			client.reader({ topic, name, start }),
			"CANNOT_CONNECT_SERVER",
			`Failed to create reader for partition ${topic} on ${url}`,
		);
		if (this.#last || start === earliest) this.#last ??= earliest;
		else if (!isFinite) this.#last = (await this.#lastMessage()).place;
		if (isFinite) {
			const { id, isAtEnd } = await this.#lastMessage();
			this.#end = id;
			this.#hasEnded = isAtEnd;
		}
		if (this.#last) bookmarks.set(topic, [{ count: this.#count, id: this.#last }]);
		this.isNamedInErrors = true;
		this.#quietSince = Date.now();
	}

	#lastMessage(): ReturnType<PulsarReader["lastMessage"]> {
		return attempt(this.#reader!.lastMessage(), "CANNOT_CONNECT_SERVER", `Failed to get last message id of topic ${this.#options.topic}`);
	}

	#refuse(place: number, error: DbError): void {
		const { traffic, log, topic } = this.#options;
		const message = this.#messages[place]!;
		const what = `Failed to parse message topic=${topic} message_id=${showId(message.id)}`;
		traffic.readFailed++;
		if (this.#ignoresErrors) log("error", `${what} error=${error.message}`);
		else this.#failure ??= { error: error.addMessage(what), place, message };
	}

	protected override read(): Next {
		if (this.#hasEnded && !this.#failure) return undefined;
		if (!this.#failure) return this.#take();
		// A view can go on behind the message.
		if (this.#isCareful) this.#advance([this.#failure.message]);
		throw this.#failure.error;
	}

	async #take(): Promise<Chunk | undefined> {
		const { traffic, topic, isFinite, log } = this.#options;
		const reader = this.#reader!;
		await reader.wait(this.#timeout);
		let found = reader.take(this.#batchCount);
		const now = Date.now();
		if (found.length === 0) {
			if (isFinite && now - this.#quietSince >= Math.max(patience, this.#timeout)) {
				log("warning", `Finish non-streaming query read for no messages received from '${topic}' in ${now - this.#quietSince} ms`);
				this.#hasEnded = true;
			}
			return this.#hasEnded ? undefined : this.silence();
		}
		this.#quietSince = now;
		if (this.#end) {
			const last = found.findIndex(({ id }) => compareIds(id, this.#end!) >= 0);
			if (last >= 0) {
				found = found.slice(0, last + 1);
				this.#hasEnded = true;
			}
		}
		const first = this.#count;
		const numbers = this.#wanted(found, first);
		this.#messages = numbers.length === found.length ? found : numbers.map((number) => found[number - first]!);
		const payloads = this.#messages.map(({ payload }) => payload);
		let rows = await this.#parser.parse(payloads);
		for (const { length } of payloads) traffic.readBytes += length;
		if (this.#isCareful && this.#failure) {
			const { place } = this.#failure;
			found = found.slice(0, numbers[place]! - first);
			this.#messages = this.#messages.slice(0, place);
			rows = firstMessages(rows, place);
		}
		this.#advance(found);
		traffic.readRows += rows.block.rows;
		return rows.block.rows === 0 ? this.silence() : this.#chunk(rows);
	}

	/** Remembers that messages have been read. */
	#advance(found: readonly PulsarMessage[]): void {
		const last = found.at(-1);
		if (!last) return;
		const start = this.#count;
		const before = this.#last && { count: start, id: this.#last };
		this.#last = last.id;
		this.#count += found.length;
		this.#given = { start, end: this.position };
		this.#givenTime = last.publishTime;
		this.#read = found;
		this.#options.bookmarks.set(this.#options.topic, [...(before ? [before] : []), { count: this.#count, id: last.id }]);
	}

	/** The numbers of the messages that have to be given. */
	#wanted({ length }: readonly PulsarMessage[], first: number): number[] {
		const numbers: number[] = [];
		for (let number = first; number < first + length; number++) {
			if (number >= this.#first && !this.#leftOut.some(({ start, end }) => number >= start && number <= end)) numbers.push(number);
		}
		return numbers;
	}

	#chunk({ block, offsets }: MessageRows): Chunk {
		const { columns } = this.#options;
		const messages = this.#messages;
		const own = new Set(columns.facts);
		const isPlain = !offsets || (block.rows === messages.length && offsets.every((start, i) => start === i));
		const found = columns.header.map((column) => {
			if (!own.has(column)) return block.find(column.name)!.column;
			const fact = factColumn(column, messages);
			return isPlain ? fact : fact.replicate(offsets);
		});
		return new Chunk(found, block.rows);
	}

	/** The content of the messages that were read last; those before are gone. */
	override rawRecords({ start, end }: SequenceRange): readonly string[] {
		const { start: first } = this.#given;
		if (first < 0) return [];
		if (end < first) return [`Messages of sn range (${start}, ${end}) were lost track`];
		return this.#read.slice(Math.max(start - first, 0), end - first + 1).map(({ payload }) => bytesToString(payload));
	}

	override close(): void {
		this.#reader?.close();
		super.close();
	}

	protected override save(output: ByteWriter): void {
		output.string(this.#options.topic);
		output.i32(this.#last ? 1 : 0);
		const { ledger, entry, batchIndex } = this.#last ?? earliest;
		output.u64(BigInt.asUintN(64, ledger));
		output.u64(BigInt.asUintN(64, entry));
		output.i32(batchIndex);
		output.u64(BigInt(this.#count));
	}

	protected override load(input: ByteReader): void {
		const { topic } = this.#options;
		const saved = input.string();
		if (saved !== topic) {
			throw new DbError("RECOVER_CHECKPOINT_FAILED", `Found mismatched topic. recovered=${saved}, current=${topic}`);
		}
		const isKnown = input.i32() === 1;
		const id = { ledger: input.i64(), entry: input.i64(), partition: -1, batchIndex: input.i32() };
		if (isKnown) this.#last = id;
		this.#count = Number(input.i64());
	}
}
