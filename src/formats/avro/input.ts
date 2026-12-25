import type { Header } from "../../common/block.ts";
import type { ByteReader } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import {
	ArrayType,
	type DataType,
	DateTime64Type,
	DecimalType,
	EnumType,
	FixedStringType,
	MapType,
	makeNullable,
	TupleType,
	types,
} from "../../types/index.ts";
import { readFormatSchema } from "../format-schema.ts";
import { type Awaitable, type InputBlock, type InputParams, RowInput } from "../input-format.ts";
import type { SchemaReader } from "../schema-reader.ts";
import { hasRegistry, REGISTRY_HEAD, readSchemaId, registryOf, type SchemaRegistry } from "../schema-registry.ts";
import { AvroDecoder } from "./decoder.ts";
import { avroError } from "./errors.ts";
import { AvroFileReader } from "./file.ts";
import { RecordReader } from "./rows.ts";
import { type AvroNode, nullBranch, parseSchema, resolved } from "./schema.ts";

/** Files of Avro. */
class AvroFileInput extends RowInput {
	#file: AvroFileReader | undefined;
	#records: RecordReader | undefined;

	protected override readPrefix(): void {
		const file = new AvroFileReader(this.input);
		this.#records = new RecordReader(this.cells, file.schema, file.values, this.settings.nullAsDefault, this.settings);
		file.start();
		this.#file = file;
	}

	protected override readRow(): boolean {
		if (!this.#file!.next()) return false;
		if (this.cells.length > 0) this.#records!.readRow((column) => this.markMissing(column));
		return true;
	}

	override reset(): void {
		super.reset();
		this.#file = undefined;
	}
}

/** Messages with one row each, without a schema of their own. */
abstract class AvroMessageInput extends RowInput {
	protected readonly decoder = new AvroDecoder(new Uint8Array(0));

	/** Reads the row. What stands behind it is lost. */
	protected readRecord(records: RecordReader): void {
		const { input } = this;
		this.decoder.follow(input);
		input.position = input.end;
		records.readRow((column) => this.markMissing(column));
	}

	protected override get canSync(): boolean {
		return true;
	}

	/** What is left of a message is of no use. */
	protected override syncAfterError(): void {
		this.input.position = this.input.end;
	}
}

/** Reads the file that `format_schema` names. */
export function schemaOfSettings(settings: FormatSettings): AvroNode {
	const text = readFormatSchema(settings, "Avro");
	if (text === undefined) throw avroError("Input stream is not good");
	return parseSchema(text);
}

/** Messages whose schema is in a file. */
class AvroSchemaInput extends AvroMessageInput {
	readonly #records: RecordReader;

	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		const schema = schemaOfSettings(settings);
		this.#records = new RecordReader(this.cells, schema, this.decoder, settings.avro.nullIsDefault, settings);
	}

	protected override readRow(): boolean {
		if (this.input.atEnd) return false;
		this.readRecord(this.#records);
		return true;
	}
}

/** Schemas of a registry, ready for use. */
const parsed = new WeakMap<SchemaRegistry, Map<number, AvroNode>>();

/** `action` is what an error says about the schema. */
export function parseRegistered(registry: SchemaRegistry, id: number, text: string, action: string): AvroNode {
	let known = parsed.get(registry);
	if (!known) parsed.set(registry, (known = new Map()));
	let schema = known.get(id);
	if (!schema) {
		try {
			schema = parseSchema(text);
		} catch (error) {
			throw new DbError("INCORRECT_DATA", `${avroText(error)}: ${action}`);
		}
		known.set(id, schema);
	}
	return schema;
}

const fetchingId = (id: number): string => `while fetching schema id = ${id}`;

/** Messages that begin with the number of their schema, which is on a server. */
class AvroConfluentInput extends AvroMessageInput {
	readonly #registry: SchemaRegistry;
	readonly #records = new Map<number, RecordReader>();
	/** The only schema whose rows are taken. */
	#only: number | undefined;
	/** The schema that is needed to go on. */
	#wanted: number | undefined;
	/** Why the schema could not be had. */
	#failure: unknown;

	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		this.#registry = registryOf(settings);
	}

	override read(): Awaitable<InputBlock | undefined> {
		const { hasOneSchema } = this.settings.registry;
		if (this.#wanted !== undefined || (hasOneSchema && this.#only === undefined)) return this.#fetchAndRead();
		const block = super.read();
		return block || this.#wanted === undefined ? block : this.#fetchAndRead();
	}

	async #fetchAndRead(): Promise<InputBlock | undefined> {
		const { hasOneSchema, subject } = this.settings.registry;
		if (hasOneSchema && this.#only === undefined) this.#only = (await this.#registry.latest(subject)).id;
		const id = this.#wanted;
		if (id !== undefined) {
			this.#wanted = undefined;
			try {
				await this.#registry.byId(id);
			} catch (error) {
				this.#failure = error;
			}
		}
		return this.read();
	}

	#recordsOf(id: number): RecordReader | undefined {
		let records = this.#records.get(id);
		const text = records ? undefined : this.#registry.known(id);
		if (text !== undefined) {
			const { cells, decoder, settings } = this;
			const schema = parseRegistered(this.#registry, id, text, fetchingId(id));
			this.#records.set(id, (records = new RecordReader(cells, schema, decoder, settings.nullAsDefault, settings)));
		}
		return records;
	}

	protected override readRow(): boolean {
		const { input } = this;
		if (this.#failure !== undefined) {
			const failure = this.#failure;
			this.#failure = undefined;
			throw failure;
		}
		if (input.atEnd) return false;
		const id = readSchemaId(input.bytes, input.position, input.end);
		if (this.#only !== undefined && this.#only !== id) {
			input.position = input.end;
			return false;
		}
		const records = this.#recordsOf(id);
		if (!records) {
			this.#wanted = id;
			return false;
		}
		input.position += REGISTRY_HEAD;
		this.readRecord(records);
		return true;
	}
}

/** What the library itself says in an error. */
export const avroText = (error: unknown): string => (error as Error).message.replace(/^.*? e\.what\(\) = /s, "");

export function createAvroInput(header: Header, settings: FormatSettings, params: InputParams): RowInput {
	const hasSchema = settings.schema.formatSchema !== "";
	if (!hasRegistry(settings)) return new (hasSchema ? AvroSchemaInput : AvroFileInput)(header, settings, params);
	if (hasSchema) {
		throw new DbError("INVALID_SETTING_VALUE", "schema_registry_url and format_schema cannot be used at the same time");
	}
	return new AvroConfluentInput(header, settings, params);
}

export const createConfluentInput = (header: Header, settings: FormatSettings, params: InputParams): RowInput =>
	new AvroConfluentInput(header, settings, params);

/** The type that a column gets for the values of an Avro type. */
export function typeOfNode(node: AvroNode): DataType {
	const { leaves, names, logical } = node;
	switch (node.type) {
		case "int":
			return logical?.name === "date" ? types.date32 : types.int32;
		case "long":
			if (logical?.name === "timestamp-millis") return new DateTime64Type(3);
			return logical?.name === "timestamp-micros" ? new DateTime64Type(6) : types.int64;
		case "boolean":
			return types.bool;
		case "float":
			return types.float32;
		case "double":
			return types.float64;
		case "string":
		case "bytes":
			if (logical?.name === "uuid") return types.uuid;
			return logical?.name === "decimal" ? new DecimalType(logical.precision, logical.scale) : types.string;
		case "enum":
			if (names.length >= 32768) throw new DbError("ILLEGAL_COLUMN", "proton supports only 8 and 16-bit Enum.");
			return new EnumType(
				names.length < 128 ? "enum8" : "enum16",
				names.map((name, i) => [name, i]),
			);
		case "fixed":
			return new FixedStringType(node.size);
		case "array":
			return new ArrayType(typeOfNode(leaves[0]!));
		case "null":
			return types.nothing;
		case "union": {
			const nullAt = nullBranch(node);
			if (nullAt === undefined) throw new DbError("ILLEGAL_COLUMN", "Avro type  UNION is not supported for inserting.");
			const type = typeOfNode(leaves[1 - nullAt]!);
			return type.canBeNullable ? makeNullable(type) : type;
		}
		case "symbolic":
			return typeOfNode(resolved(node));
		case "record":
			return new TupleType(leaves.map(typeOfNode), names);
		case "map":
			return new MapType(typeOfNode(leaves[0]!), typeOfNode(leaves[1]!));
	}
}

export function headerOfSchema({ type, leaves, names }: AvroNode): Header {
	if (type !== "record") throw new DbError("TYPE_MISMATCH", "Root schema must be a record");
	return leaves.map((leaf, i) => ({ name: names[i]!, type: typeOfNode(leaf) }));
}

/** Finds the columns in the schema that a message names. */
export class ConfluentSchemaReader implements SchemaReader {
	readonly rowsRead = 0;
	readonly isDone = true;
	readonly hasFixedOrder = false;
	readonly #registry: SchemaRegistry;

	constructor(settings: FormatSettings) {
		this.#registry = registryOf(settings);
	}

	async read(input: ByteReader): Promise<Header> {
		const id = readSchemaId(input.bytes, input.position, input.end);
		return headerOfSchema(parseRegistered(this.#registry, id, await this.#registry.byId(id), fetchingId(id)));
	}
}

/** Finds the columns in the schema that the settings name: that of a file, or the newest one of a subject. The data are not looked at. */
export class AvroSchemaReader implements SchemaReader {
	readonly rowsRead = 0;
	readonly hasFixedOrder = true;
	readonly #settings: FormatSettings;

	constructor(settings: FormatSettings) {
		this.#settings = settings;
	}

	read(): Awaitable<Header> {
		const settings = this.#settings;
		if (!hasRegistry(settings)) return headerOfSchema(schemaOfSettings(settings));
		const registry = registryOf(settings);
		const { subject, refreshes } = settings.registry;
		return registry
			.latest(subject, refreshes)
			.then(({ id, schema }) => headerOfSchema(parseRegistered(registry, id, schema, `while fetching schema for subject ${subject}`)));
	}
}
