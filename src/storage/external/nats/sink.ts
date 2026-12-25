import type { Header } from "../../../common/block.ts";
import { Block } from "../../../common/block.ts";
import { DbError } from "../../../common/errors.ts";
import { NatsError } from "../../../connectors/nats/errors.ts";
import { writeHeaders } from "../../../connectors/nats/headers.ts";
import type { JetStream } from "../../../connectors/nats/jetstream.ts";
import { within } from "../../../connectors/timing.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import type { Chunk } from "../../../processors/chunk.ts";
import type { FormatSettings } from "../../../serialization/index.ts";
import type { Sink } from "../../table.ts";
import { headerReader, messageHeaders, messageKey, messageTime } from "../facts.ts";
import { MessageOutput } from "../message-output.ts";
import type { Traffic } from "../stream.ts";

export interface NatsSinkOptions {
	readonly header: Header;
	readonly jetStream: JetStream;
	readonly subject: string;
	readonly format: string;
	readonly settings: FormatSettings;
	readonly context: QueryContext;
	readonly oneMessagePerRow: boolean;
	readonly traffic: Traffic;
	readonly log: (level: "error" | "warning" | "information", message: string) => void;
}

/** So many messages may be on their way without an answer. */
const mostOutstanding = 256;

/** Sends the rows of queries to a stream. */
export class NatsSink implements Sink {
	readonly header: Header;
	readonly #options: NatsSinkOptions;
	readonly #output: MessageOutput;
	readonly #outstanding = new Set<Promise<void>>();
	#error: DbError | undefined;
	#hasEnded = false;

	constructor(options: NatsSinkOptions) {
		const { header, format, settings, context, oneMessagePerRow } = options;
		this.header = header;
		this.#options = options;
		const special = new Set([messageKey, messageTime, messageHeaders]);
		const content = header.filter(({ name }) => !special.has(name));
		const rows = oneMessagePerRow ? 1 : context.settings.number("max_insert_block_size");
		this.#output = new MessageOutput(content, format, settings, { rows, bytes: 0 });
	}

	async write({ columns, rows }: Chunk): Promise<void> {
		if (rows === 0) return;
		if (this.#hasEnded) throw new DbError("CANNOT_CONNECT_SERVER", "NATSJetstreamSink cannot consume data because the sink has stopped");
		const block = new Block(
			this.header.map((column, i) => ({ ...column, column: columns[i]!.full() })),
			rows,
		);
		const keys = block.find(messageKey)?.column;
		const headers = block.find(messageHeaders);
		const headersOf = headers && headerReader(headers.column);
		let row = 0;
		await this.#output.write(block, (message) => {
			const place = row++;
			const subject = (keys && !keys.isNullAt(place) && (keys.get(place) as string)) || this.#options.subject;
			this.#send(subject, message, headersOf && writeHeaders(headersOf(place)));
			if (this.#error) throw this.#error;
			return this.#outstanding.size < mostOutstanding ? undefined : Promise.race(this.#outstanding);
		});
		if (this.#error) throw this.#error;
	}

	#send(subject: string, message: Uint8Array, headers: Uint8Array | undefined): void {
		const { jetStream, traffic, log } = this.#options;
		const { length } = message;
		const sent = jetStream.publish(subject, message, headers).then(
			({ seq, duplicate }) => {
				this.#outstanding.delete(sent);
				traffic.writtenBytes += length;
				traffic.writtenRows++;
				if (duplicate) log("warning", `Duplicate message detected on subject '${subject}' seq=${seq}`);
			},
			(error) => {
				this.#outstanding.delete(sent);
				traffic.writtenFailed++;
				const text = error instanceof NatsError ? error.problem : (error as Error).message;
				this.#error ??= new DbError("CANNOT_CONNECT_SERVER", `Failed to publish message to JetStream subject '${subject}': ${text}`);
			},
		);
		this.#outstanding.add(sent);
	}

	/** Waits until the server has everything. */
	async flush(): Promise<void> {
		const patience = this.#options.context.settings.number("insert_timeout_ms");
		const late = (): Error => new DbError("TIMEOUT_EXCEEDED", `NATS JetStream checkpoint timed out, outstanding=${this.#outstanding.size}`);
		await within(Promise.all(this.#outstanding), patience, late);
		if (this.#error) throw this.#error;
	}

	async finish(): Promise<void> {
		this.#hasEnded = true;
		await this.flush();
	}

	abort(): void {
		this.#hasEnded = true;
	}
}
