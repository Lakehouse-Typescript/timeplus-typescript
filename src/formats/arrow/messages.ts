import type { ByteString } from "../../common/bstr.ts";
import { ArrowError, invalid } from "./errors.ts";
import { BadMessage, FlatReader, FlatWriter, type Table, type TableDescription, table, type Written } from "./flatbuffers.ts";
import { type ArrowField, type ArrowType, arrow, arrowField, type TimeUnit, timeUnits } from "./types.ts";

/** The messages in which files and streams of Arrow describe their columns and the places of the data. */

const empty = table({});
const int = table({ bitWidth: "i32", isSigned: "bool" });
const keyValue = table({ key: "string", value: "string" });
const keyValues = { tables: () => keyValue } as const;

/** The types in the order of their numbers, which start at 1. */
const typeTables = {
	Null: empty,
	Int: int,
	FloatingPoint: table({ precision: "i16" }),
	Binary: empty,
	Utf8: empty,
	Bool: empty,
	Decimal: table({ precision: "i32", scale: "i32", bitWidth: ["i32", 128] }),
	Date: table({ unit: ["i16", 1] }),
	Time: table({ unit: ["i16", 1], bitWidth: ["i32", 32] }),
	Timestamp: table({ unit: "i16", timezone: "string" }),
	Interval: table({ unit: "i16" }),
	List: empty,
	Struct_: empty,
	Union: table({ mode: "i16", typeIds: { numbers: "i32" } }),
	FixedSizeBinary: table({ byteWidth: "i32" }),
	FixedSizeList: table({ listSize: "i32" }),
	Map: table({ keysSorted: "bool" }),
	Duration: table({ unit: ["i16", 1] }),
	LargeBinary: empty,
	LargeUtf8: empty,
	LargeList: empty,
	RunEndEncoded: empty,
	BinaryView: empty,
	Utf8View: empty,
	ListView: empty,
	LargeListView: empty,
} satisfies Record<string, TableDescription>;

type TypeName = keyof typeof typeTables;
const typeNames = Object.keys(typeTables) as TypeName[];

const dictionaryEncoding = table({ id: "i64", indexType: { table: () => int }, isOrdered: "bool", dictionaryKind: "i16" });
const field: TableDescription = table({
	name: "string",
	nullable: "bool",
	type: { union: typeNames.map((name) => () => typeTables[name]) },
	dictionary: { table: () => dictionaryEncoding },
	children: { tables: () => field },
	customMetadata: keyValues,
});
const schemaTable = table({
	endianness: "i16",
	fields: { tables: () => field },
	customMetadata: keyValues,
	features: { numbers: "i64" },
});

const nodeStruct = [
	["length", "i64"],
	["nullCount", "i64"],
] as const;
const bufferStruct = [
	["offset", "i64"],
	["length", "i64"],
] as const;
const blockStruct = [
	["offset", "i64"],
	["metadataLength", "i32"],
	["bodyLength", "i64"],
] as const;

const bodyCompression = table({ codec: "i8", method: "i8" });
const recordBatch = table({
	length: "i64",
	nodes: { structs: nodeStruct },
	buffers: { structs: bufferStruct },
	compression: { table: () => bodyCompression },
	variadicBufferCounts: { numbers: "i64" },
});
const dictionaryBatch = table({ id: "i64", data: { table: () => recordBatch }, isDelta: "bool" });
const messageTable = table({
	version: "i16",
	header: { union: [() => schemaTable, () => dictionaryBatch, () => recordBatch, () => empty, () => empty] },
	bodyLength: "i64",
	customMetadata: keyValues,
});
const footerTable = table({
	version: "i16",
	schema: { table: () => schemaTable },
	dictionaries: { structs: blockStruct },
	recordBatches: { structs: blockStruct },
	customMetadata: keyValues,
});

export type MessageKind = "schema" | "dictionary" | "record batch" | "tensor" | "sparse tensor" | "unknown";
const messageKinds: readonly MessageKind[] = ["unknown", "schema", "dictionary", "record batch", "tensor", "sparse tensor"];

/** The version of the layout, counted from 0. */
const newestVersion = 4;
const oldestVersion = 3;

export interface FieldNode {
	readonly length: number;
	readonly nullCount: number;
}

export interface BufferPlace {
	readonly offset: number;
	readonly length: number;
}

export type BodyCodec = "none" | "lz4_frame" | "zstd";

/** Where the arrays of a batch are in the bytes behind a message. */
export interface BatchPlaces {
	readonly length: number;
	readonly nodes: readonly FieldNode[] | undefined;
	readonly buffers: readonly BufferPlace[] | undefined;
	/** How many buffers with long texts each column of views has. */
	readonly viewBuffers: readonly number[] | undefined;
	readonly codec: BodyCodec;
	/** Before version 5 of the layout unions have a map of nulls. */
	readonly hasUnionNulls: boolean;
}

export interface DictionaryPlaces extends BatchPlaces {
	readonly id: number;
	readonly isDelta: boolean;
}

export interface Message {
	readonly kind: MessageKind;
	readonly bodyLength: number;
	readonly table: Table;
	readonly version: number;
}

const ioError = (text: string): ArrowError => new ArrowError("IOError", text);
const notImplemented = (text: string): ArrowError => new ArrowError("NotImplemented", text);

function notNull<T>(value: T | undefined, name: string): T {
	if (value === undefined) throw ioError(`Unexpected null field ${name} in flatbuffer-encoded metadata`);
	return value;
}

function readTable(bytes: Uint8Array, description: TableDescription, problem: string): Table {
	try {
		return new FlatReader(bytes).root(description);
	} catch (error) {
		if (error instanceof BadMessage) throw ioError(problem);
		throw error;
	}
}

/** Keys and values that users have added; they only have to be there. */
function checkMetadata(pairs: readonly Table[] | undefined): Map<ByteString, ByteString> {
	const found = new Map<ByteString, ByteString>();
	for (const pair of pairs ?? []) {
		const key = notNull(pair.key as ByteString | undefined, "custom_metadata.key");
		const value = notNull(pair.value as ByteString | undefined, "custom_metadata.value");
		if (!found.has(key)) found.set(key, value);
	}
	return found;
}

export function readMessage(bytes: Uint8Array): Message {
	const message = readTable(bytes, messageTable, "Invalid flatbuffers message.");
	const { version, bodyLength } = message;
	if (bodyLength < 0) throw ioError("Invalid IPC message: negative bodyLength");
	return { kind: messageKinds[message.headerKind] ?? "unknown", bodyLength, table: message, version };
}

/** What a message has to be all right for besides its form. */
export function checkMessage({ version, table: message }: Message): void {
	if (version < oldestVersion) throw invalid("Old metadata version not supported");
	if (version > newestVersion) throw invalid(`Unsupported future MetadataVersion: ${version}`);
	checkMetadata(message.customMetadata);
}

const codecNames = new Map<string, BodyCodec>([
	["uncompressed", "none"],
	["lz4", "lz4_frame"],
	["lz4_frame", "lz4_frame"],
	["zstd", "zstd"],
]);

function codecOf(batch: Table, { version, table: message }: Message): BodyCodec {
	const { compression } = batch;
	if (compression) {
		if (compression.method !== 0) throw invalid("This library only supports BUFFER compression method");
		if (compression.codec === 0) return "lz4_frame";
		if (compression.codec === 1) return "zstd";
		throw invalid("Unsupported codec in RecordBatch::compression metadata");
	}
	// Files of version 0.17 say it with a key.
	const name = version === oldestVersion ? checkMetadata(message.customMetadata).get("ARROW:experimental_compression") : undefined;
	if (name === undefined) return "none";
	const codec = codecNames.get(name.toLowerCase());
	if (!codec) throw invalid(`Unrecognized compression type: ${name}`);
	return codec;
}

const placesOf = (batch: Table, message: Message): BatchPlaces => ({
	length: batch.length,
	nodes: batch.nodes,
	buffers: batch.buffers,
	viewBuffers: batch.variadicBufferCounts,
	codec: codecOf(batch, message),
	hasUnionNulls: message.version < newestVersion,
});

export function batchOf(message: Message): BatchPlaces {
	if (message.kind !== "record batch") throw ioError("Header-type of flatbuffer-encoded Message is not RecordBatch.");
	return placesOf(notNull(message.table.header, "Message.header"), message);
}

export function dictionaryOf(message: Message): DictionaryPlaces {
	if (message.kind !== "dictionary") throw ioError("Header-type of flatbuffer-encoded Message is not DictionaryBatch.");
	const { id, isDelta, data } = notNull(message.table.header as Table | undefined, "Message.header");
	return { ...placesOf(notNull(data, "DictionaryBatch.data"), message), id, isDelta: isDelta !== 0 };
}

export interface FileFooter {
	readonly schema: Table | undefined;
	readonly dictionaries: readonly BlockPlace[];
	readonly batches: readonly BlockPlace[];
}

export interface BlockPlace {
	readonly offset: number;
	readonly metadataLength: number;
	readonly bodyLength: number;
}

export function readFooter(bytes: Uint8Array): FileFooter {
	const { schema, dictionaries, recordBatches, customMetadata } = readTable(
		bytes,
		footerTable,
		"Verification of flatbuffer-encoded Footer failed.",
	);
	checkMetadata(customMetadata);
	return { schema, dictionaries: dictionaries ?? [], batches: recordBatches ?? [] };
}

/** Columns and the dictionaries that belong to them. */
export interface ArrowSchema {
	readonly fields: readonly ArrowField[];
	readonly isBigEndian: boolean;
	/** Numbers of the dictionaries by the place of their field: indexes joined with points. */
	readonly dictionaryIds: ReadonlyMap<string, number>;
	readonly dictionaryTypes: ReadonlyMap<number, ArrowType>;
}

function integerType({ bitWidth, isSigned }: Table): ArrowType {
	if (bitWidth > 64) throw notImplemented("Integers with more than 64 bits not implemented");
	if (bitWidth < 8) throw notImplemented("Integers with less than 8 bits not implemented");
	if (bitWidth !== 8 && bitWidth !== 16 && bitWidth !== 32 && bitWidth !== 64) {
		throw notImplemented("Integers not in cstdint are not implemented");
	}
	return { id: `${isSigned ? "" : "u"}int${bitWidth as 8 | 16 | 32 | 64}` };
}

const unitOf = (unit: number): TimeUnit => timeUnits[unit] ?? "s";
const intervals = ["month_interval", "day_time_interval", "month_day_nano_interval"] as const;

function decimalType({ precision, scale, bitWidth }: Table): ArrowType {
	if (bitWidth !== 128 && bitWidth !== 256) throw invalid("Library only supports 128-bit or 256-bit decimal values");
	const most = bitWidth === 128 ? 38 : 76;
	if (precision < 1 || precision > most) throw invalid(`Decimal precision out of range [1, ${most}]: ${precision}`);
	return { id: bitWidth === 128 ? "decimal" : "decimal256", precision, scale };
}

function onlyChild(name: string, children: readonly ArrowField[]): ArrowField {
	if (children.length !== 1) throw invalid(`${name} must have exactly 1 child field`);
	return children[0]!;
}

function typeOf(name: TypeName | undefined, type: Table, children: readonly ArrowField[], number: number): ArrowType {
	switch (name) {
		case "Null":
			return { id: "null" };
		case "Int":
			return integerType(type);
		case "FloatingPoint":
			return { id: type.precision === 0 ? "halffloat" : type.precision === 1 ? "float" : "double" };
		case "Binary":
			return { id: "binary" };
		case "Utf8":
			return { id: "utf8" };
		case "LargeBinary":
			return { id: "large_binary" };
		case "LargeUtf8":
			return { id: "large_utf8" };
		case "Bool":
			return { id: "bool" };
		case "Decimal":
			return decimalType(type);
		case "Date":
			return { id: type.unit === 0 ? "date32" : "date64" };
		case "Time": {
			const isShort = type.unit !== 2 && type.unit !== 3;
			if (isShort && type.bitWidth !== 32) throw invalid("Time is 32 bits for second/milli unit");
			if (!isShort && type.bitWidth !== 64) throw invalid("Time is 64 bits for micro/nano unit");
			return { id: isShort ? "time32" : "time64", unit: unitOf(type.unit) };
		}
		case "Timestamp":
			return { id: "timestamp", unit: unitOf(type.unit), timeZone: type.timezone ?? "" };
		case "Duration":
			return { id: "duration", unit: unitOf(type.unit) };
		case "Interval": {
			const id = intervals[type.unit];
			if (!id) throw notImplemented("Unrecognized interval type.");
			return { id };
		}
		case "List":
			return { id: "list", item: onlyChild(name, children) };
		case "LargeList":
			return { id: "large_list", item: onlyChild(name, children) };
		case "ListView":
			return { id: "list_view", item: onlyChild(name, children) };
		case "LargeListView":
			return { id: "large_list_view", item: onlyChild(name, children) };
		case "BinaryView":
			return { id: "binary_view" };
		case "Utf8View":
			return { id: "utf8_view" };
		case "RunEndEncoded": {
			const [ends, values] = children;
			if (!ends || !values || children.length > 2) throw invalid("RunEndEncoded must have exactly 2 child fields");
			if (!/^int(16|32|64)$/.test(ends.type.id)) {
				throw invalid("RunEndEncoded run_ends field must be typed as: int16, int32, or int64");
			}
			return { id: "run_end_encoded", fields: [arrowField("run_ends", ends.type, false), arrowField("values", values.type, true)] };
		}
		case "FixedSizeList":
			return { id: "fixed_size_list", item: onlyChild(name, children), length: type.listSize };
		case "Map": {
			const item = onlyChild(name, children);
			if (item.nullable || item.type.id !== "struct" || item.type.fields.length !== 2) {
				throw invalid("Map's key-item pairs must be non-nullable structs");
			}
			const [key, value] = item.type.fields;
			if (key!.nullable) throw invalid("Map's keys must be non-nullable");
			const entry = arrow.struct([
				{ ...key!, name: "key" },
				{ ...value!, name: "value" },
			]);
			return { id: "map", item: arrowField("entries", entry, false), keysSorted: type.keysSorted !== 0 };
		}
		case "Struct_":
			return { id: "struct", fields: children };
		case "Union": {
			const codes: number[] = type.typeIds ?? children.map((_, i) => i);
			if (codes.some((code) => code !== (code << 24) >> 24)) throw invalid("union type id out of bounds");
			if (codes.length !== children.length) throw invalid("Union should get the same number of fields as type codes");
			if (codes.some((code) => code < 0)) throw invalid("Union type code out of bounds");
			return { id: type.mode === 0 ? "sparse_union" : "dense_union", fields: children, codes };
		}
		case "FixedSizeBinary":
			if (type.byteWidth < 0) throw invalid(`Negative FixedSizeBinaryType byte width`);
			return { id: "fixed_size_binary", width: type.byteWidth };
		default:
			if (number === 0) throw invalid("Type metadata cannot be none");
			throw invalid(`Unrecognized type: ${number}`);
	}
}

const sameType = (a: ArrowType, b: ArrowType): boolean => JSON.stringify(a) === JSON.stringify(b);

export function schemaOf(found: Table | undefined): ArrowSchema {
	const schema = notNull(found, "schema");
	const dictionaryIds = new Map<string, number>();
	const dictionaryTypes = new Map<number, ArrowType>();
	const read = (written: Table, place: string): ArrowField => {
		const { name = "", nullable, type, typeKind, dictionary, children = [], customMetadata } = written;
		checkMetadata(customMetadata);
		const parts = (children as Table[]).map((child, i) => read(child, `${place}.${i}`));
		if (typeKind <= typeNames.length) notNull(type, "Field.type");
		const value = typeOf(typeNames[typeKind - 1], type, parts, typeKind);
		const isNullable = nullable !== 0;
		if (!dictionary) return { name, type: value, nullable: isNullable };
		const { id, isOrdered } = dictionary;
		const index = integerType(notNull(dictionary.indexType, "DictionaryEncoding.indexType"));
		dictionaryIds.set(place, id);
		const known = dictionaryTypes.get(id);
		if (known && !sameType(known, value)) throw new ArrowError("Key error", `Conflicting dictionary types for id ${id}`);
		dictionaryTypes.set(id, known ?? value);
		return { name, type: { id: "dictionary", index, value, ordered: isOrdered !== 0 }, nullable: isNullable };
	};
	const fields = notNull(schema.fields as Table[] | undefined, "Schema.fields").map((child, i) => read(child, `${i}`));
	checkMetadata(schema.customMetadata);
	return { fields, isBigEndian: schema.endianness !== 0, dictionaryIds, dictionaryTypes };
}

export function schemaOfMessage(message: Message): ArrowSchema {
	if (message.kind !== "schema") {
		throw ioError(`Expected IPC message of type schema but got ${message.kind}`);
	}
	if (message.bodyLength !== 0) throw ioError("Unexpected body in IPC message of type schema");
	return schemaOf(message.table.header);
}

/** Numbers the dictionaries of columns in the order in which they come. */
export function numberDictionaries(fields: readonly ArrowField[]): Map<ArrowType, number> {
	const ids = new Map<ArrowType, number>();
	const visit = ({ type }: ArrowField): void => {
		if (type.id === "dictionary") ids.set(type, ids.size);
		partsOf(type).forEach(visit);
	};
	fields.forEach(visit);
	return ids;
}

/** The fields inside of a type. */
export function partsOf(type: ArrowType): readonly ArrowField[] {
	switch (type.id) {
		case "list":
		case "large_list":
		case "list_view":
		case "large_list_view":
		case "fixed_size_list":
		case "map":
			return [type.item];
		case "struct":
		case "sparse_union":
		case "dense_union":
		case "run_end_encoded":
			return type.fields;
		case "dictionary":
			return partsOf(type.value);
		default:
			return [];
	}
}

class SchemaWriter {
	readonly #writer: FlatWriter;
	readonly #ids: ReadonlyMap<ArrowType, number>;

	constructor(writer: FlatWriter, ids: ReadonlyMap<ArrowType, number>) {
		this.#writer = writer;
		this.#ids = ids;
	}

	write(fields: readonly ArrowField[]): Written {
		const written = this.#writer.tables(fields.map((child) => this.#field(child)));
		return this.#writer.table(schemaTable, { fields: written });
	}

	#field({ name, type, nullable }: ArrowField): Written {
		const writer = this.#writer;
		const value = type.id === "dictionary" ? type.value : type;
		const children = partsOf(value).map((child) => this.#field(child));
		const [typeName, written] = this.#type(value);
		let dictionary: Written | undefined;
		if (type.id === "dictionary") {
			const [, indexType] = this.#type(type.index);
			dictionary = writer.table(dictionaryEncoding, { id: this.#ids.get(type)!, indexType, isOrdered: type.ordered ?? false });
		}
		const text = writer.string(name);
		return writer.table(field, {
			name: text,
			nullable,
			typeKind: typeNames.indexOf(typeName) + 1,
			type: written,
			dictionary,
			children: writer.tables(children),
		});
	}

	#type(type: ArrowType): [name: TypeName, written: Written] {
		const write = (name: TypeName, values?: Record<string, number | boolean | undefined>): [TypeName, Written] => [
			name,
			this.#writer.table(typeTables[name], values),
		];
		switch (type.id) {
			case "null":
				return write("Null");
			case "bool":
				return write("Bool");
			case "halffloat":
			case "float":
			case "double":
				return write("FloatingPoint", { precision: type.id === "halffloat" ? 0 : type.id === "float" ? 1 : 2 });
			case "binary":
				return write("Binary");
			case "utf8":
				return write("Utf8");
			case "large_binary":
				return write("LargeBinary");
			case "large_utf8":
				return write("LargeUtf8");
			case "fixed_size_binary":
				return write("FixedSizeBinary", { byteWidth: type.width });
			case "decimal":
			case "decimal256":
				return write("Decimal", { precision: type.precision, scale: type.scale, bitWidth: type.id === "decimal" ? 128 : 256 });
			case "date32":
			case "date64":
				return write("Date", { unit: type.id === "date32" ? 0 : 1 });
			case "time32":
			case "time64":
				return write("Time", { unit: timeUnits.indexOf(type.unit), bitWidth: type.id === "time32" ? 32 : 64 });
			case "timestamp": {
				const timezone = type.timeZone === "" ? undefined : this.#writer.string(type.timeZone);
				return write("Timestamp", { unit: timeUnits.indexOf(type.unit), timezone });
			}
			case "duration":
				return write("Duration", { unit: timeUnits.indexOf(type.unit) });
			case "month_interval":
			case "day_time_interval":
			case "month_day_nano_interval":
				return write("Interval", { unit: intervals.indexOf(type.id) });
			case "list":
				return write("List");
			case "large_list":
				return write("LargeList");
			case "fixed_size_list":
				return write("FixedSizeList", { listSize: type.length });
			case "map":
				return write("Map", { keysSorted: type.keysSorted ?? false });
			case "struct":
				return write("Struct_");
			case "sparse_union":
			case "dense_union":
			case "dictionary":
				throw notImplemented(`Unable to convert type: ${type.id}`);
			default: {
				const [, unsigned, width] = /^(u?)int(\d+)$/.exec(type.id)!;
				return write("Int", { bitWidth: Number(width), isSigned: unsigned === "" });
			}
		}
	}
}

type Ids = ReadonlyMap<ArrowType, number>;

function finishMessage(writer: FlatWriter, headerKind: number, header: Written, bodyLength: number): Uint8Array {
	return writer.finish(writer.table(messageTable, { version: newestVersion, headerKind, header, bodyLength }));
}

export function writeSchemaMessage(fields: readonly ArrowField[], ids: Ids): Uint8Array {
	const writer = new FlatWriter();
	return finishMessage(writer, 1, new SchemaWriter(writer, ids).write(fields), 0);
}

export interface WrittenBatch {
	readonly length: number;
	readonly nodes: readonly FieldNode[];
	readonly buffers: readonly BufferPlace[];
	readonly bodyLength: number;
	readonly codec: BodyCodec;
}

function writeBatch(writer: FlatWriter, { length, nodes, buffers, codec }: WrittenBatch): Written {
	const nodeList = writer.structs(
		nodeStruct,
		nodes.map((node) => [node.length, node.nullCount]),
	);
	const bufferList = writer.structs(
		bufferStruct,
		buffers.map((buffer) => [buffer.offset, buffer.length]),
	);
	const compression = codec === "none" ? undefined : writer.table(bodyCompression, { codec: codec === "zstd" ? 1 : 0 });
	return writer.table(recordBatch, { length, nodes: nodeList, buffers: bufferList, compression });
}

export function writeBatchMessage(batch: WrittenBatch): Uint8Array {
	const writer = new FlatWriter();
	return finishMessage(writer, 3, writeBatch(writer, batch), batch.bodyLength);
}

export function writeDictionaryMessage(batch: WrittenBatch, id: number, isDelta: boolean): Uint8Array {
	const writer = new FlatWriter();
	const data = writeBatch(writer, batch);
	return finishMessage(writer, 2, writer.table(dictionaryBatch, { id, data, isDelta }), batch.bodyLength);
}

export function writeFooter(
	fields: readonly ArrowField[],
	ids: Ids,
	dictionaries: readonly BlockPlace[],
	batches: readonly BlockPlace[],
): Uint8Array {
	const writer = new FlatWriter();
	const schema = new SchemaWriter(writer, ids).write(fields);
	const blocks = (places: readonly BlockPlace[]): Written =>
		writer.structs(
			blockStruct,
			places.map(({ offset, metadataLength, bodyLength }) => [offset, metadataLength, bodyLength]),
		);
	const dictionaryBlocks = blocks(dictionaries);
	const batchBlocks = blocks(batches);
	return writer.finish(
		writer.table(footerTable, { version: newestVersion, schema, dictionaries: dictionaryBlocks, recordBatches: batchBlocks }),
	);
}
