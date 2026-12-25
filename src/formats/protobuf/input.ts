import { dropBehind } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import type { ByteReader } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import { type Awaitable, type CellReader, type InputBlock, type InputParams, RowInput } from "../input-format.ts";
import type { SchemaReader } from "../schema-reader.ts";
import { MessageSchemas, registryOf } from "../schema-registry.ts";
import { ProtobufDecoder } from "./decoder.ts";
import type { ProtoMessage } from "./descriptors.ts";
import { missingColumns, planFor } from "./plan.ts";
import { missingFiller, ReaderMaker, type ValueReader } from "./read-values.ts";
import { messageAt, messageFor, messageOfSchema, registeredFile } from "./schemas.ts";
import { headerOfMessage } from "./types.ts";

/** Reads one kind of message into the columns of a header. */
class MessageReader {
	readonly #fields: ValueReader;
	readonly #fill: (row: number) => void;
	/** Columns that no field is for. */
	readonly missing: readonly number[];

	constructor(message: ProtoMessage, cells: readonly CellReader[], decoder: ProtobufDecoder, settings: FormatSettings) {
		const names = cells.map(({ name }) => name);
		const types = cells.map(({ type }) => type);
		const outputs = cells.map(({ builder }) => builder);
		const plan = planFor(names, types, message, { isForWriting: false, opensWrappers: settings.protobuf.flattensWrappers });
		this.missing = missingColumns(plan, cells.length);
		this.#fields = new ReaderMaker(decoder, settings).fields(plan, outputs);
		this.#fill = missingFiller(names, types, this.missing, outputs);
	}

	read(row: number): void {
		this.#fields.read(row);
		this.#fill(row);
	}
}

abstract class ProtobufInput extends RowInput {
	protected readonly decoder = new ProtobufDecoder();

	protected makeReader(message: ProtoMessage): MessageReader {
		return new MessageReader(message, this.cells, this.decoder, this.settings);
	}

	/** Reads the fields of the message that the decoder is in; nothing if only rows are counted. */
	protected readFields(reader: MessageReader | undefined): void {
		if (!reader) return;
		reader.read(this.rows);
		for (const column of reader.missing) this.markMissing(column);
	}

	/** A row that was left in the middle can have parts that are longer than others. */
	protected override dropRow(): void {
		for (const { builder } of this.cells) dropBehind(builder, this.rows);
		super.dropRow();
	}
}

/** Messages behind one another with their lengths before them, or a single one that is all of the input. */
class ProtobufRowInput extends ProtobufInput {
	override readonly isPartial: boolean;
	readonly #hasLengths: boolean;
	readonly #message: ProtoMessage;
	#reader: MessageReader | undefined;

	constructor(header: Header, settings: FormatSettings, params: InputParams, hasLengths: boolean) {
		super(header, settings, params);
		this.isPartial = hasLengths;
		this.#hasLengths = hasLengths;
		this.#message = messageFor(header, settings, false);
	}

	protected override readRow(): boolean {
		const { decoder, input } = this;
		if (this.cells.length > 0) this.#reader ??= this.makeReader(this.#message);
		decoder.follow(input);
		if (decoder.atEnd) return false;
		try {
			decoder.startMessage(this.#hasLengths);
			this.readFields(this.#reader);
			decoder.endMessage();
		} finally {
			input.position = decoder.position;
		}
		return true;
	}

	protected override get canSync(): boolean {
		return true;
	}

	protected override syncAfterError(): void {
		this.decoder.endMessage(true);
		this.input.position = this.decoder.position;
	}
}

/** All messages stand in one that is around them, whose length is before it. */
class ProtobufListInput extends ProtobufInput {
	override readonly isPartial = true;
	readonly #reader: MessageReader | undefined;
	/** Bytes that are left of the message around the others; fewer than none if one of them is too long. */
	#left = 0;

	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		const message = messageFor(header, settings, true);
		this.#reader = header.length > 0 ? this.makeReader(message) : undefined;
	}

	protected override readRow(): boolean {
		const { decoder, input } = this;
		decoder.follow(input);
		if (this.#left < 0) decoder.refuse(true);
		if (decoder.atEnd) {
			if (this.#left > 0) throw new DbError("ATTEMPT_TO_READ_AFTER_EOF", "Attempt to read after eof");
			return false;
		}
		this.#left ||= decoder.sizeOfNext();
		const start = decoder.position;
		decoder.resumeMessage(this.#left);
		decoder.nextField();
		decoder.startNested();
		this.readFields(this.#reader);
		decoder.endNested();
		input.position = decoder.position;
		this.#left -= decoder.position - start;
		return true;
	}

	override reset(): void {
		super.reset();
		this.#left = 0;
	}
}

/** The place of a message in its file: how many messages stand before it, and those around it. */
function readIndexes(input: ByteReader, decoder: ProtobufDecoder): number[] {
	decoder.follow(input);
	const count = decoder.signedVarint();
	const most = 128;
	if (count < 0 || count > most) {
		throw new DbError(
			"INVALID_DATA",
			`Confluent protobuf message index count ${count} is out of valid range [0, ${most}]. The message may be missing the required message-index array in its wire format.`,
		);
	}
	const indexes = Array.from({ length: count }, () => decoder.signedVarint());
	input.position = decoder.position;
	return count === 0 ? [0] : indexes;
}

/** Messages that begin with the number of their schema, which is on a server. */
class ProtobufRegistryInput extends ProtobufInput {
	readonly #schemas: MessageSchemas;
	readonly #readers = new Map<string, MessageReader>();

	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		this.#schemas = new MessageSchemas(settings);
	}

	override read(): Awaitable<InputBlock | undefined> {
		return this.#schemas.read(() => super.read());
	}

	override prepareMessage(message: ByteReader): Promise<void> | undefined {
		return this.#schemas.prepare(message);
	}

	#readerOf(id: number, indexes: readonly number[]): MessageReader {
		const key = `${id} ${indexes.join(" ")}`;
		let reader = this.#readers.get(key);
		if (!reader) {
			const { registry } = this.#schemas;
			const file = registeredFile(registry, id, registry.known(id)!, this.settings.protobuf.collapsesMapEntries);
			this.#readers.set(key, (reader = this.makeReader(messageAt(file, indexes))));
		}
		return reader;
	}

	protected override readRow(): boolean {
		const { decoder, input } = this;
		if (input.atEnd) return false;
		const id = this.#schemas.take(input);
		if (id === undefined) return false;
		const reader = this.#readerOf(id, readIndexes(input, decoder));
		decoder.follow(input);
		decoder.startMessage(false);
		this.readFields(reader);
		decoder.endMessage();
		input.position = decoder.position;
		return true;
	}
}

export const createProtobufInput = (header: Header, settings: FormatSettings, params: InputParams): RowInput =>
	new ProtobufRowInput(header, settings, params, true);

export const createProtobufListInput = (header: Header, settings: FormatSettings, params: InputParams): RowInput =>
	new ProtobufListInput(header, settings, params);

export function createProtobufSingleInput(header: Header, settings: FormatSettings, params: InputParams): RowInput {
	if (settings.registry.url === "") return new ProtobufRowInput(header, settings, params, false);
	if (settings.schema.formatSchema === "") return new ProtobufRegistryInput(header, settings, params);
	throw new DbError("INVALID_SETTING_VALUE", "kafka_schema_registry_url and format_schema cannot be used at the same time");
}

/** Finds the columns in the schema that the settings name: that of a file, or the newest one of a subject. The data are not looked at. */
export class ProtobufSchemaReader implements SchemaReader {
	readonly rowsRead = 0;
	readonly hasFixedOrder = true;
	readonly #settings: FormatSettings;
	readonly #isList: boolean;

	constructor(settings: FormatSettings, isList: boolean) {
		this.#settings = settings;
		this.#isList = isList;
	}

	read(): Awaitable<Header> {
		const settings = this.#settings;
		const { skipsUnsupported, collapsesMapEntries } = settings.protobuf;
		const { formatSchema } = settings.schema;
		if (this.#isList || formatSchema !== "") {
			return headerOfMessage(messageOfSchema(formatSchema, this.#isList, settings), skipsUnsupported);
		}
		const registry = registryOf(settings);
		const { subject, refreshes } = settings.registry;
		return registry
			.latest(subject, refreshes)
			.then(({ id, schema }) => headerOfMessage(registeredFile(registry, id, schema, collapsesMapEntries).messages[0]!, skipsUnsupported));
	}
}
