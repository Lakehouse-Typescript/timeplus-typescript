import { type Column, ColumnVector } from "../../../columns/index.ts";
import { bytesToString } from "../../../common/bstr.ts";
import type { ByteReader, ByteWriter } from "../../../common/bytes.ts";
import { DbError } from "../../../common/errors.ts";
import { NatsError } from "../../../connectors/nats/errors.ts";
import { readHeaders } from "../../../connectors/nats/headers.ts";
import { type AckPolicy, type ConsumerConfig, type JetStream, Pull, type StreamMessage } from "../../../connectors/nats/jetstream.ts";
import { Backoff, sleep } from "../../../connectors/timing.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { Chunk } from "../../../processors/chunk.ts";
import type { Next } from "../../../processors/operator.ts";
import { type SequenceRange, type SourceFacts, StreamingSource } from "../../../processors/streaming-source.ts";
import type { FormatSettings } from "../../../serialization/index.ts";
import type { DataType } from "../../../types/index.ts";
import { checkText, headersFact, type MessageColumns, messageHeaders, messageKey, messageTime, textFact, wholeNumbers } from "../facts.ts";
import { MessageParser, type MessageRows } from "../messages.ts";
import type { Traffic } from "../stream.ts";

export interface NatsSourceOptions {
	readonly jetStream: () => Promise<JetStream>;
	readonly stream: string;
	/** Where the first query starts with a consumer. Its name is that of the setting, or one that only this query has. */
	readonly consumer: ConsumerConfig;
	/** Others may read with the same consumer, and it stays when the query ends. */
	readonly isShared: boolean;
	readonly batch: number;
	/** Milliseconds that a request for messages may take. */
	readonly patience: number;
	/** So long the source tries to go on if the server does not give messages any more. */
	readonly stallTimeout: number;
	/** Ends when there are no more messages. */
	readonly isFinite: boolean;
	readonly columns: MessageColumns;
	readonly format: string;
	readonly settings: FormatSettings;
	readonly context: QueryContext;
	readonly traffic: Traffic;
	readonly log: (level: "error" | "warning" | "information", message: string) => void;
}

const nothing: SequenceRange = { start: -1, end: -1 };
/** Nanoseconds that the server keeps the consumer of a query that has gone away without a word. */
const forgetAfter = 5 * 60 * 1e9;

const plainFacts: Readonly<Record<string, (messages: readonly StreamMessage[]) => Column>> = {
	[messageTime]: (messages) => wholeNumbers(messages.map(({ time }) => time)),
	_tp_append_time: (messages) => wholeNumbers(messages.map(({ time }) => time)),
	_nats_timestamp: (messages) => wholeNumbers(messages.map(({ time }) => time)),
	_tp_process_time: ({ length }) => wholeNumbers(new Float64Array(length).fill(Date.now())),
	_tp_shard: ({ length }) => new ColumnVector("i32", new Int32Array(length)),
	_tp_sn: (messages) => wholeNumbers(messages.map(({ sequence }) => sequence)),
};

const mostRemembered = 10_000;

/** A column that says something about messages. */
function factColumn(name: string, type: DataType, messages: readonly StreamMessage[]): Column {
	if (name === messageHeaders) {
		return headersFact(
			type,
			messages.map(({ headers }) => (headers ? readHeaders(headers) : [])),
		);
	}
	const plain = plainFacts[name];
	return (
		plain?.(messages) ??
		textFact(
			type,
			messages.map(({ subject }) => subject),
		)
	);
}

/** The rows of the first `count` messages. */
function firstMessages({ block, offsets }: MessageRows, count: number): MessageRows {
	return offsets ? { block: block.slice(0, offsets[count]!), offsets: offsets.slice(0, count + 1) } : { block: block.slice(0, count) };
}

/** Remembers which messages a consumer has given that others may use as well. A server gives messages again if it hears nothing of them. */
class SeenMessages {
	readonly #starts: number[] = [];
	readonly #ends: number[] = [];
	#last = -1;
	#lastDelivery = -1;

	/** False if the message was there before. */
	add(sequence: number, delivery: number): boolean {
		const starts = this.#starts;
		const ends = this.#ends;
		const last = ends.at(-1) ?? -1;
		const isNext = delivery === this.#lastDelivery + 1 && this.#last === last;
		this.#last = sequence;
		this.#lastDelivery = delivery;
		if (sequence > last) {
			// Nobody else has got a message between two that come right after each other.
			if (isNext && ends.length > 0) ends[ends.length - 1] = sequence;
			else {
				starts.push(sequence);
				ends.push(sequence);
				if (starts.length > mostRemembered) {
					starts.shift();
					ends.shift();
				}
			}
			return true;
		}
		const place = ends.findIndex((end) => sequence <= end);
		if (starts[place]! <= sequence) return false;
		starts.splice(place, 0, sequence);
		ends.splice(place, 0, sequence);
		return true;
	}
}

/**
 * Reads the messages of a stream for a subject. The position is the number that the stream gives to a message, so that a view goes on
 * with the right one, whatever the consumer on the server knows.
 */
export class NatsSource extends StreamingSource {
	readonly name = "NATSJetstreamSource";
	readonly #options: NatsSourceOptions;
	readonly #parser: MessageParser;
	readonly #timeout: number;
	readonly #ignoresErrors: boolean;
	#pull: Pull | undefined;
	/** The consumer that nobody but this source uses. */
	#own: { readonly jetStream: JetStream; readonly name: string } | undefined;
	/** The next message to read, if that does not depend on the consumer. */
	#next: number | undefined;
	/** The first message that a shared consumer had to give when this source came. */
	#first: number | undefined;
	/** The last message that has to be read again before the consumer goes on, which has got it already. */
	#target: number | undefined;
	/** Messages up to this one have been read. */
	#floor = -1;
	/** Those beyond {@link #floor} that a shared consumer has given. */
	readonly #seen = new SeenMessages();
	#processed = -1;
	#given = nothing;
	#givenTime = 0;
	#leftOut: readonly SequenceRange[] = [];
	/** Stops right before a message that is wrong, since a view goes on there. Otherwise the rows of the others are given first. */
	readonly #isCareful: boolean;
	/** What is wrong with a message, and which one it is. */
	#failure: { readonly error: DbError; readonly sequence: number; readonly message: number } | undefined;
	/** The messages that are read now. */
	#messages: readonly StreamMessage[] = [];
	readonly #backoff = new Backoff(100, 5000);
	/** When the server has failed for the first time, and since then has not given anything. */
	#failedSince: number | undefined;
	#consumers = 0;
	#isClosed = false;

	constructor(options: NatsSourceOptions) {
		super(options.columns.header);
		const { columns, format, settings, context, log } = options;
		this.#options = options;
		this.#timeout = context.settings.number("record_consume_timeout_ms") || 100;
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
			check: key && ((message) => checkText(key.type, this.#messages[message]!.subject)),
			onError: (message, error) => this.#refuse(message, error),
			log: (message) => log("warning", `${this.#place}: ${message}`),
		});
	}

	get #place(): string {
		const { consumer, stream } = this.#options;
		return `subject='${consumer.filter_subject}' stream='${stream}'`;
	}

	override get position(): number {
		return this.#processed;
	}

	override get facts(): SourceFacts {
		const { consumer, stream } = this.#options;
		const processed = this.#processed;
		return {
			...super.facts,
			description: `subject=${consumer.filter_subject} stream=${stream}`,
			processed: this.#given,
			processedTime: this.#givenTime,
			available: processed < 0 ? nothing : { start: 0, end: processed },
		};
	}

	override leaveOut(ranges: readonly SequenceRange[]): void {
		this.#leftOut = ranges;
	}

	override restartAt(sn: number): void {
		if (sn < 0) return;
		this.#next = sn;
		this.#floor = sn - 1;
		this.#processed = sn - 1;
	}

	#refuse(message: number, error: DbError): void {
		const { traffic, log } = this.#options;
		const { subject, sequence } = this.#messages[message]!;
		const place = `Failed to parse message subject='${subject}'`;
		traffic.readFailed++;
		if (this.#ignoresErrors) log("error", `${place}: ${error.message}`);
		else if (!this.#isCareful || !this.#failure) this.#failure = { error: error.addMessage(place), sequence, message };
	}

	protected override read(): Next {
		if (!this.#failure) return this.#take();
		const { error, sequence } = this.#failure;
		if (this.#isCareful) this.#given = { start: sequence, end: sequence };
		throw error;
	}

	override async open(): Promise<void> {
		this.#pull ??= await this.#open();
	}

	async #take(): Promise<Chunk | undefined> {
		const { context, traffic } = this.#options;
		let found: readonly StreamMessage[];
		try {
			this.#pull ??= await this.#open();
			await this.#pull.wait(this.#timeout);
			found = this.#pull.take(context.settings.number("max_block_size"));
		} catch (error) {
			await this.#recover(error);
			return this.silence();
		}
		this.#failedSince = undefined;
		this.#backoff.reset();
		if (found.length === 0) {
			if (!this.#pull.isEmpty) return this.silence();
			if (this.#target !== undefined) return this.#endCatchingUp();
			return this.#options.isFinite ? undefined : this.silence();
		}
		let messages = found.filter((message) => this.#isWanted(message));
		// What is empty has no row, which formats see differently.
		this.#messages = messages.filter(({ payload }) => payload.length > 0);
		const payloads = this.#messages.map(({ payload }) => payload);
		let rows = await this.#parser.parse(payloads);
		this.#acknowledge(found);
		if (this.#isCareful && this.#failure) {
			const { message, sequence } = this.#failure;
			messages = messages.slice(
				0,
				messages.findIndex((one) => one.sequence === sequence),
			);
			this.#messages = this.#messages.slice(0, message);
			rows = firstMessages(rows, message);
		}
		if (messages.length > 0) {
			const sequences = messages.map(({ sequence }) => sequence);
			this.#given = { start: Math.min(...sequences), end: Math.max(...sequences) };
			this.#givenTime = messages.at(-1)!.time;
			this.#processed = Math.max(this.#processed, this.#given.end);
		}
		if (this.#target !== undefined && found.at(-1)!.sequence >= this.#target) this.#endCatchingUp();
		for (const { length } of payloads) traffic.readBytes += length;
		traffic.readRows += rows.block.rows;
		return rows.block.rows === 0 ? this.silence() : this.#chunk(rows);
	}

	#chunk({ block, offsets }: MessageRows): Chunk {
		const { columns } = this.#options;
		const messages = this.#messages;
		const own = new Set(columns.facts);
		const isPlain = !offsets || (block.rows === messages.length && offsets.every((start, i) => start === i));
		const found = columns.header.map((column) => {
			if (!own.has(column)) return block.find(column.name)!.column;
			const fact = factColumn(column.name, column.type, messages);
			return isPlain ? fact : fact.replicate(offsets);
		});
		return new Chunk(found, block.rows);
	}

	/** False for messages that have been read before, or that must not be given. */
	#isWanted({ sequence, delivery }: StreamMessage): boolean {
		if (sequence <= this.#floor || (!this.#own && !this.#seen.add(sequence, delivery))) return false;
		if (this.#target !== undefined && sequence > this.#target) return false;
		if (this.#own) this.#floor = sequence;
		return !this.#leftOut.some(({ start, end }) => sequence >= start && sequence <= end);
	}

	#acknowledge(messages: readonly StreamMessage[]): void {
		const policy: AckPolicy = this.#target === undefined ? this.#options.consumer.ack_policy : "none";
		if (policy === "none") return;
		for (const message of policy === "all" ? messages.slice(-1) : messages) this.#pull!.acknowledge(message);
	}

	/** Tries later if the server is away for a while. */
	async #recover(cause: unknown): Promise<void> {
		if (!(cause instanceof NatsError)) throw cause;
		const { isFinite, stallTimeout, traffic, log } = this.#options;
		const now = Date.now();
		this.#failedSince ??= now;
		const isPassing = cause.problem === "Connection Disconnected" || cause.problem === "Mismatch";
		if ((isFinite && !isPassing) || this.#isClosed || now - this.#failedSince >= stallTimeout) {
			traffic.readFailed++;
			throw new DbError("CANNOT_RECEIVE_MESSAGE", `Failed to fetch messages from NATS JetStream: ${this.#place}: ${cause.problem}`);
		}
		log("warning", `${this.#place}: reading stopped and will begin again: ${cause.message}`);
		// Others may have got the messages that a query has missed, but a view is alone with its consumer.
		if (this.#own) this.#next = this.#floor + 1;
		else if (this.#isCareful) this.#next = this.#processed >= 0 ? this.#processed + 1 : this.#first;
		this.#target = undefined;
		await this.#closePull();
		await sleep(this.#backoff.next());
	}

	async #closePull(): Promise<void> {
		const own = this.#own;
		this.#own = undefined;
		this.#pull?.close();
		this.#pull = undefined;
		if (!own || own.jetStream.connection.isClosed) return;
		try {
			await own.jetStream.deleteConsumer(this.#options.stream, own.name);
		} catch {
			// The server forgets it.
		}
	}

	/** Finds the consumer, or makes it, so that the next message is the one that this source needs. */
	async #open(): Promise<Pull> {
		const { isShared, consumer, stream, isFinite } = this.#options;
		const jetStream = await this.#options.jetStream();
		try {
			if (!isShared) return await this.#openOwn(jetStream, consumer, isFinite);
			const { delivered } = await jetStream.useConsumer(stream, consumer);
			this.#first ??= delivered.stream_seq + 1;
			const next = this.#next;
			if (next !== undefined && delivered.stream_seq >= next && this.#target === undefined) {
				const pull = await this.#catchUp(jetStream, next, delivered.stream_seq);
				if (pull) return pull;
			}
			return this.#pullFrom(jetStream, consumer.name, isFinite);
		} catch (error) {
			if (!(error instanceof NatsError) || this.#failedSince !== undefined) throw error;
			const place = `${this.#place} consumer='${consumer.name}'`;
			throw new DbError("CANNOT_CONNECT_SERVER", `Failed to create JetStream pull subscription: ${place}: ${error.problem}`);
		}
	}

	async #openOwn(jetStream: JetStream, { durable_name: _, ...wanted }: ConsumerConfig, isFinite: boolean): Promise<Pull> {
		// The consumer of an earlier try may still be there.
		const name = `${wanted.name}${this.#consumers++ === 0 ? "" : `-${this.#consumers}`}`;
		const add = (where: Partial<ConsumerConfig>) => {
			return jetStream.addConsumer(this.#options.stream, { ...wanted, ...where, name, inactive_threshold: forgetAfter });
		};
		const next = this.#next;
		const start = { deliver_policy: "by_start_sequence" as const, opt_start_seq: Math.max(1, next ?? 0), opt_start_time: undefined };
		// A stream that is a queue has only what nobody has acknowledged, and wants to give all of it.
		const { delivered } = await (next === undefined
			? add({})
			: add(start).catch(() => add({ ...start, deliver_policy: "all", opt_start_seq: undefined })));
		this.#own = { jetStream, name };
		// With this number, a message that comes while the source is away will not be lost, wherever the consumer was told to begin.
		this.#next ??= delivered.stream_seq + 1;
		this.#floor = Math.max(this.#floor, this.#next - 1);
		this.#processed = Math.max(this.#processed, this.#floor);
		return this.#pullFrom(jetStream, name, isFinite);
	}

	#pullFrom(jetStream: JetStream, consumer: string, isFinite: boolean): Pull {
		const { stream, batch, patience } = this.#options;
		return new Pull(jetStream, { stream, consumer, batch, patience, isFinite, isAlone: this.#own !== undefined });
	}

	/** Reads messages again that the shared consumer has got before the query was stopped. */
	async #catchUp(jetStream: JetStream, next: number, target: number): Promise<Pull | undefined> {
		const { consumer, log } = this.#options;
		try {
			const pull = await this.#openOwn(jetStream, { ...consumer, name: `${consumer.name}-from-${next}`, ack_policy: "none" }, true);
			this.#target = target;
			return pull;
		} catch (error) {
			if (!(error instanceof NatsError)) throw error;
			// A stream may allow a single consumer only, and forgets what that has got.
			log("warning", `Messages of ${this.#place} from ${next} to ${target} cannot be read again: ${error.message}`);
			return undefined;
		}
	}

	async #endCatchingUp(): Promise<Chunk> {
		this.#floor = Math.max(this.#floor, this.#target!);
		this.#next = this.#floor + 1;
		this.#target = undefined;
		await this.#closePull();
		return this.silence();
	}

	/** The content of messages that are read once more. */
	override async rawRecords({ start, end }: SequenceRange): Promise<readonly string[]> {
		const { consumer, stream, batch, patience } = this.#options;
		const jetStream = await this.#options.jetStream();
		const { state } = await jetStream.stream(stream);
		if (end < state.first_seq) return [`Messages at sn range (${start}, ${end}) were gone`];
		const name = `${consumer.name}-fetch-${start}-${this.#consumers++}`;
		await jetStream.addConsumer(stream, {
			name,
			deliver_policy: "by_start_sequence",
			opt_start_seq: Math.max(1, start),
			ack_policy: "none",
			filter_subject: consumer.filter_subject,
			inactive_threshold: forgetAfter,
		});
		const pull = new Pull(jetStream, {
			stream,
			consumer: name,
			batch: Math.min(batch, end - start + 1),
			patience,
			isFinite: true,
			isAlone: true,
		});
		const found: string[] = [];
		try {
			for (let last = start - 1; last < end && !pull.isEmpty; ) {
				await pull.wait(patience);
				for (const { sequence, payload } of pull.take(batch)) {
					last = sequence;
					if (last <= end && payload.length > 0) found.push(bytesToString(payload));
				}
			}
			return found;
		} finally {
			pull.close();
			await jetStream.deleteConsumer(stream, name).catch(() => {});
		}
	}

	override close(): void {
		this.#isClosed = true;
		void this.#closePull();
		super.close();
	}

	protected override save(output: ByteWriter): void {
		const { filter_subject, name } = this.#options.consumer;
		output.string(filter_subject);
		output.string(name);
		output.u64(BigInt(this.#processed));
	}

	protected override load(input: ByteReader): void {
		const { filter_subject } = this.#options.consumer;
		const subject = input.string();
		if (subject !== filter_subject) {
			throw new DbError("RECOVER_CHECKPOINT_FAILED", `Found mismatched NATS subject. recovered=${subject}, current=${filter_subject}`);
		}
		input.string();
		const sn = Number(input.i64());
		if (sn >= 0) this.restartAt(sn + 1);
	}
}
