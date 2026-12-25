import { Block, type Header } from "../../../common/block.ts";
import { DbError } from "../../../common/errors.ts";
import { patience } from "../../../connectors/pulsar/client.ts";
import type { PulsarProducer } from "../../../connectors/pulsar/producer.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import type { Chunk } from "../../../processors/chunk.ts";
import type { FormatSettings } from "../../../serialization/index.ts";
import type { Sink } from "../../table.ts";
import { headerLister, messageHeaders, messageKey } from "../facts.ts";
import { MessageOutput } from "../message-output.ts";
import type { Traffic } from "../stream.ts";

export interface PulsarSinkOptions {
	readonly header: Header;
	readonly producer: PulsarProducer;
	readonly format: string;
	readonly settings: FormatSettings;
	readonly context: QueryContext;
	readonly oneMessagePerRow: boolean;
	readonly traffic: Traffic;
	readonly log: (level: "error" | "warning" | "information", message: string) => void;
}

/** Sends the rows of queries to a topic. */
export class PulsarSink implements Sink {
	readonly header: Header;
	readonly #options: PulsarSinkOptions;
	readonly #output: MessageOutput;
	readonly #patience: number;
	#hasEnded = false;

	constructor(options: PulsarSinkOptions) {
		const { header, format, settings, context, oneMessagePerRow } = options;
		this.header = header;
		this.#options = options;
		this.#patience = context.settings.number("insert_timeout_ms");
		const content = header.filter(({ name }) => name !== messageKey && name !== messageHeaders);
		this.#output = new MessageOutput(content, format, settings, {
			rows: oneMessagePerRow ? 1 : context.settings.number("max_insert_block_size"),
			bytes: context.settings.number("max_insert_block_bytes"),
		});
	}

	async write({ columns, rows }: Chunk): Promise<void> {
		if (rows === 0) return;
		const { producer, traffic } = this.#options;
		const block = new Block(
			this.header.map((column, i) => ({ ...column, column: columns[i]!.full() })),
			rows,
		);
		const keys = block.find(messageKey)?.column;
		const headers = block.find(messageHeaders);
		const headersOf = headers && headerLister(headers.column);
		let row = 0;
		await this.#output.write(block, (message) => {
			const place = row++;
			traffic.writtenBytes += message.length;
			traffic.writtenRows++;
			return producer.send(message, keys && (keys.get(place) as string), headersOf?.(place));
		});
	}

	/** What is wrong with messages that could not be sent. */
	#takeFailure(): string | undefined {
		const { producer, traffic } = this.#options;
		const { lastError, failed } = producer;
		if (!lastError) return undefined;
		traffic.writtenFailed += failed;
		producer.forgetFailures();
		return `Failed to send messages, error_count=${failed} last_error=${lastError.result}`;
	}

	/** Waits until the broker has everything. */
	async flush(): Promise<void> {
		const { producer } = this.#options;
		producer.flush();
		const isSettled = await producer.settled(this.#patience);
		const failure = this.#takeFailure();
		if (failure) throw new DbError("INVALID_DATA", failure);
		if (!isSettled) throw new DbError("TIMEOUT_EXCEEDED", `Timed out waiting for acks, missing_acks=${producer.outstanding}`);
	}

	/** As in Proton, only the log hears of messages that are lost now. */
	async finish(): Promise<void> {
		if (this.#hasEnded) return;
		this.#hasEnded = true;
		const { producer, log } = this.#options;
		producer.flush();
		await producer.settled(patience);
		const failure = this.#takeFailure();
		if (failure) log("error", failure);
		await producer.close();
	}

	abort(): void {
		void this.finish();
	}
}
