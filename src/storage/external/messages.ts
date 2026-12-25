import { StringBuilder } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import { ByteReader } from "../../common/bytes.ts";
import { type DbError, toDbError } from "../../common/errors.ts";
import { type InputFormat, type InputParams, RowInput } from "../../formats/input-format.ts";
import { createInput } from "../../formats/registry.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { inputParams } from "../../interpreter/input-params.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import { concatBlocks } from "../mergetree/blocks.ts";

/** Reads rows out of messages, each of which is an input of its own. */

/** The rows of several messages. */
export interface MessageRows {
	readonly block: Block;
	/** Where the rows of each message start, and their number at the end; none if each message has one row. */
	readonly offsets?: Uint32Array;
}

export interface MessageParserOptions {
	readonly format: string;
	readonly settings: FormatSettings;
	readonly context: QueryContext;
	/** The columns to read. */
	readonly header: Header;
	/** Names of all columns that a message has, for formats that do not have them. */
	readonly names: readonly string[];
	/** The columns alone are not enough: the number of rows of each message has to be known. */
	readonly countsRows: boolean;
	/** Throws if something besides the content is wrong with a message. */
	readonly check?: ((message: number) => void) | undefined;
	/** Called with messages that cannot be read. Throws if they must not be left out. */
	onError(message: number, error: DbError): void;
	/** Hears that messages will be read one by one. */
	readonly log?: (message: string) => void;
}

const hasNames = /WithNames(AndTypes)?$/;
const most = 64 << 20;

/** The number as it stands before the bytes of a message of Protobuf, in 7 bits each. */
function writeSize(bytes: Uint8Array, at: number, size: number): number {
	let rest = size;
	for (; rest > 127; rest >>>= 7) bytes[at++] = (rest & 127) | 128;
	bytes[at++] = rest;
	return at;
}

export class MessageParser {
	readonly #options: MessageParserOptions;
	/** Reads one message after the other. */
	#input: InputFormat | undefined;
	/** Reads many messages in one go. */
	#batch: InputFormat | undefined;
	readonly #withSizes: boolean;
	/** All messages of a batch. */
	#bytes = new Uint8Array(0);

	constructor(options: MessageParserOptions) {
		this.#options = options;
		this.#withSizes = options.format === "ProtobufSingle";
	}

	/** A format may not like the columns, which is an error of reading, not of making a source. */
	#open(): InputFormat {
		const { format, header, settings, context, names } = this.#options;
		const params: InputParams = { ...inputParams(context), ...(!hasNames.test(format) && { fieldNames: names }) };
		const create = (name: string): InputFormat => createInput(name, header, settings, params);
		const input = create(format);
		if (context.settings.bool("parse_messages_in_batch")) {
			if (this.#withSizes) {
				if (settings.settings.string("kafka_schema_registry_url") === "") this.#batch = create("Protobuf");
			} else if (format === "JSONEachRow") this.#batch = input;
		}
		return input;
	}

	async parse(messages: readonly Uint8Array[]): Promise<MessageRows> {
		this.#input ??= this.#open();
		return (await this.#parseTogether(messages)) ?? this.#parseEach(this.#input, messages);
	}

	#join(messages: readonly Uint8Array[]): ByteReader {
		let size = 0;
		for (const { length } of messages) size += length + (this.#withSizes ? 5 : 0);
		if (this.#bytes.length < size) this.#bytes = new Uint8Array(size);
		const bytes = this.#bytes;
		let at = 0;
		for (const message of messages) {
			if (this.#withSizes) at = writeSize(bytes, at, message.length);
			bytes.set(message, at);
			at += message.length;
		}
		if (size > most) this.#bytes = new Uint8Array(0);
		return new ByteReader(bytes, 0, at);
	}

	/** Reads all messages as one input. Gives nothing if that does not work, so that they have to be read one by one. */
	async #parseTogether(messages: readonly Uint8Array[]): Promise<MessageRows | undefined> {
		const { countsRows, check, log } = this.#options;
		const input = this.#batch;
		if (!input) return undefined;
		try {
			const block = await this.#readAll(input, this.#join(messages));
			if (countsRows && block.rows !== messages.length) {
				log?.("The rows of the messages do not fit to their number, they are read one by one from now on.");
				this.#batch = undefined;
				return undefined;
			}
			if (check) for (let i = 0; i < messages.length; i++) check(i);
			return { block };
		} catch (error) {
			log?.(`Cannot read messages together: ${toDbError(error).message}`);
			return undefined;
		}
	}

	async #readAll(input: InputFormat, bytes: ByteReader): Promise<Block> {
		try {
			input.reset();
			input.feed(bytes);
			const blocks: Block[] = [];
			for (;;) {
				const next = await input.read();
				if (!next) break;
				blocks.push(next.block);
			}
			return blocks.length > 0 ? concatBlocks(blocks) : this.#noRows();
		} catch (error) {
			input.reset();
			throw error;
		}
	}

	#noRows(): Block {
		return new Block(
			this.#options.header.map((column) => ({ ...column, column: column.type.defaults(0) })),
			0,
		);
	}

	async #parseEach(input: InputFormat, messages: readonly Uint8Array[]): Promise<MessageRows> {
		const { header, format, check, onError } = this.#options;
		const offsets = new Uint32Array(messages.length + 1);
		const blocks: Block[] = [];
		const text = format === "RawBLOB" && header[0]!.type.id === "string" ? new StringBuilder(messages.length) : undefined;
		let rows = 0;
		for (const [i, message] of messages.entries()) {
			try {
				check?.(i);
				if (text) {
					if (message.length > 0) {
						text.appendBytes(message);
						rows++;
					}
				} else if (input instanceof RowInput) {
					const bytes = new ByteReader(message);
					await input.prepareMessage(bytes);
					rows += input.readMessage(bytes);
				} else {
					const block = await this.#readAll(input, new ByteReader(message));
					rows += block.rows;
					blocks.push(block);
				}
			} catch (cause) {
				const error = toDbError(cause);
				// Messages have no place for it.
				error.place = undefined;
				onError(i, error);
			}
			offsets[i + 1] = rows;
		}
		if (text) return { block: new Block([{ ...header[0]!, column: text.finish() }], rows), offsets };
		if (input instanceof RowInput) return { block: input.takeRows().block, offsets };
		return { block: blocks.length > 0 ? concatBlocks(blocks) : this.#noRows(), offsets };
	}
}
