import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { type ByteString, stringToBytes } from "../../common/bstr.ts";
import { ByteWriter } from "../../common/bytes.ts";
import { snappyCompress } from "../../common/compression/index.ts";
import { Deflater } from "../../common/compression/streams/deflate.ts";
import { joinBytes } from "../../common/compression/transform.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { crc32 } from "../../common/hash/crc.ts";
import { Regex, RegexError } from "../../common/regex/index.ts";
import { type FormatSettings, getSerialization, type Serialization } from "../../serialization/index.ts";
import type {
	ArrayType,
	DataType,
	DateTime64Type,
	DecimalType,
	EnumType,
	FixedStringType,
	LowCardinalityType,
	MapType,
	NullableType,
	TupleType,
	TypeId,
} from "../../types/index.ts";
import { RowOutputFormat } from "../output-format.ts";
import {
	AvroEncoder,
	arrayWriter,
	enumWriter,
	longWriter,
	lowCardinalityWriter,
	mapWriter,
	nullableWriter,
	shortDecimalWriter,
	simpleWriter,
	tupleWriter,
	type ValueWriter,
} from "./encoder.ts";
import { avroError } from "./errors.ts";
import { type AvroCodec, MAGIC, SYNC_SIZE } from "./file.ts";
import {
	AvroName,
	type AvroNode,
	arrayOf,
	checkUnique,
	compactJson,
	logicalOf,
	mapOf,
	newNode,
	nodeToJson,
	validSchema,
} from "./schema.ts";

/** Writes files of Avro whose schema is made from the columns. */

/** Bytes that a block may have at least and at most before the next one begins. */
const syncLimits = [32, 1 << 30] as const;

interface Field {
	readonly node: AvroNode;
	readonly write: ValueWriter;
}

const simpleNodes: Readonly<Partial<Record<TypeId, () => AvroNode>>> = {
	bool: () => newNode("boolean"),
	uint8: () => newNode("int"),
	uint16: () => newNode("int"),
	uint32: () => newNode("int"),
	int8: () => newNode("int"),
	int16: () => newNode("int"),
	int32: () => newNode("int"),
	datetime: () => newNode("int"),
	ipv4: () => newNode("int"),
	date: () => newNode("int", { logical: logicalOf("date") }),
	date32: () => newNode("int", { logical: logicalOf("date") }),
	uint64: () => newNode("long"),
	int64: () => newNode("long"),
	float32: () => newNode("float"),
	float64: () => newNode("double"),
	uuid: () => newNode("string", { logical: logicalOf("uuid") }),
	nothing: () => newNode("null"),
};

const decimalNode = (precision: number, scale: number): AvroNode => newNode("bytes", { logical: logicalOf("decimal", precision, scale) });

/** Makes the schema that fits to the columns, and the functions that write their values. */
class SchemaMaker {
	readonly #out: AvroEncoder;
	readonly #settings: FormatSettings;
	/** Columns with matching names hold text, others may have any bytes. */
	readonly #texts: Regex;
	/** Counts the types, for names that differ. */
	#count = 0;

	constructor(out: AvroEncoder, settings: FormatSettings) {
		this.#out = out;
		this.#settings = settings;
		const pattern = settings.avro.stringColumns;
		try {
			this.#texts = new Regex(pattern);
		} catch (error) {
			if (!(error instanceof RegexError)) throw error;
			const help = "Look at https://github.com/google/re2/wiki/Syntax for reference.";
			throw new DbError("CANNOT_COMPILE_REGEXP", `Avro: cannot compile re2: ${pattern}, error: ${error.message}. ${help}`);
		}
	}

	record(name: ByteString, fields: readonly { name: ByteString; make: () => Field }[]): { node: AvroNode; writers: ValueWriter[] } {
		const node = newNode("record", { name: AvroName.parse(name) });
		const writers: ValueWriter[] = [];
		for (const field of fields) {
			const { node: leaf, write } = field.make();
			AvroName.parse(field.name);
			node.names.push(field.name);
			checkUnique(node.names, "name");
			node.leaves.push(leaf);
			node.defaults.push(undefined);
			writers.push(write);
		}
		return { node, writers };
	}

	#isText(name: ByteString): boolean {
		const bytes = stringToBytes(name);
		return this.#texts.find(bytes, 0, bytes.length, 0, new Int32Array(this.#texts.groups * 2 + 2));
	}

	field(type: DataType, name: ByteString): Field {
		const out = this.#out;
		const count = ++this.#count;
		const { id } = type;
		const make = simpleNodes[id];
		const simple = simpleWriter(id, out);
		if (make) return { node: make(), write: simple! };
		const fixed = (label: string, size: number): Field => {
			return { node: newNode("fixed", { name: AvroName.parse(label + count), size }), write: simple! };
		};
		switch (id) {
			case "uint128":
			case "int128":
				return fixed(id, 16);
			case "uint256":
			case "int256":
				return fixed(id, 32);
			case "fixed_string":
				return fixed("fixed_", (type as FixedStringType).width);
			case "ipv6":
				return fixed("ipv6_", 16);
			case "decimal32":
			case "decimal64":
			case "decimal128":
			case "decimal256": {
				const { precision, scale } = type as DecimalType;
				return { node: decimalNode(precision, scale), write: simple! };
			}
			case "datetime64": {
				const { scale } = type as DateTime64Type;
				if (scale !== 3 && scale !== 6) return { node: decimalNode(18, scale), write: shortDecimalWriter(out) };
				return {
					node: newNode("long", { logical: logicalOf(scale === 3 ? "timestamp-millis" : "timestamp-micros") }),
					write: longWriter(out),
				};
			}
			case "string":
				return { node: newNode(this.#isText(name) ? "string" : "bytes"), write: simple! };
			case "enum8":
			case "enum16": {
				const node = newNode("enum", { name: AvroName.parse(`${id}${id === "enum8" ? "_" : ""}${count}`) });
				for (const [symbol] of (type as EnumType).values) {
					AvroName.parse(symbol);
					node.names.push(symbol);
				}
				return { node, write: enumWriter(type as EnumType, out) };
			}
			case "array": {
				const { node, write } = this.field((type as ArrayType).nested, name);
				return { node: arrayOf(node), write: arrayWriter(write, out) };
			}
			case "nullable": {
				const field = this.field((type as NullableType).nested, name);
				if (field.node.type === "null") return field;
				return { node: newNode("union", { leaves: [newNode("null"), field.node] }), write: nullableWriter(field.write, 0, out) };
			}
			case "low_cardinality": {
				const { node, write } = this.field((type as LowCardinalityType).nested, name);
				return { node, write: lowCardinalityWriter(write) };
			}
			case "tuple": {
				const { elements, names } = type as TupleType;
				const fields = elements.map((element, i) => ({ name: names[i]!, make: () => this.field(element, names[i]!) }));
				const { node, writers } = this.record(name, fields);
				return { node, write: tupleWriter(writers) };
			}
			case "map": {
				const { key, value } = type as MapType;
				const { node, write } = this.field(value, `${name}.value`);
				return { node: mapOf(node), write: mapWriter(textWriter(key, out, this.#settings), write, out) };
			}
			default:
				throw new DbError("ILLEGAL_COLUMN", `Type ${type.name} is not supported for Avro output`);
		}
	}
}

/** Writes values as text. */
function textWriter(type: DataType, out: AvroEncoder, settings: FormatSettings): ValueWriter {
	const serialization = getSerialization(type);
	const text = new ByteWriter(64);
	return (column, row) => {
		text.clear();
		serialization.writeText("plain", column, row, text, settings);
		out.sized(text.bytes, 0, text.length);
	};
}

function compressDeflate(bytes: Uint8Array): Uint8Array {
	const deflater = new Deflater("raw");
	return joinBytes([deflater.push(bytes).slice(), deflater.finish()]);
}

/** The checksum of the values comes behind them. */
function compressSnappy(bytes: Uint8Array): Uint8Array {
	const compressed = snappyCompress(bytes);
	const block = new Uint8Array(compressed.length + 4);
	block.set(compressed);
	new DataView(block.buffer).setUint32(compressed.length, crc32(bytes));
	return block;
}

const codecs: Readonly<Partial<Record<string, { name: AvroCodec; compress: (bytes: Uint8Array) => Uint8Array }>>> = {
	"": { name: "snappy", compress: compressSnappy },
	null: { name: "null", compress: (bytes) => bytes },
	deflate: { name: "deflate", compress: compressDeflate },
	snappy: { name: "snappy", compress: compressSnappy },
};

/** Formats of Avro write the values of all columns behind one another. */
export abstract class AvroOutput extends RowOutputFormat {
	override readonly contentType = "application/octet-stream";
	override readonly processor = "AvroRowOutputFormat";

	protected override writeField(_serialization: Serialization, _column: Column, _row: number): void {}
}

export class AvroFileOutput extends AvroOutput {
	/** The values of the block that is not finished. */
	readonly #values = new AvroEncoder(4096);
	readonly #between = new AvroEncoder(4096);
	readonly #writers: readonly ValueWriter[];
	readonly #schema: ByteString;
	readonly #sync = new Uint8Array(SYNC_SIZE);
	#rows = 0;

	constructor(header: Header, settings: FormatSettings) {
		super(header, settings);
		const maker = new SchemaMaker(this.#values, settings);
		const fields = header.map(({ name, type }) => {
			const make = (): Field => {
				try {
					return maker.field(type, name);
				} catch (error) {
					throw toDbError(error).addMessage(`column ${name}`);
				}
			};
			return { name, make };
		});
		const { node, writers } = maker.record("row", fields);
		this.#writers = writers;
		this.#schema = compactJson(nodeToJson(validSchema(node)));
	}

	protected override writePrefix(): void {
		const { codec, syncInterval } = this.settings.avro;
		const known = codecs[codec];
		if (!known) throw new DbError("BAD_ARGUMENTS", `Avro codec ${codec} is not available`);
		const [least, most] = syncLimits;
		if (syncInterval < least || syncInterval > most) {
			throw avroError(`Invalid sync interval: ${syncInterval}. Should be between ${least} and ${most}`);
		}
		crypto.getRandomValues(this.#sync);
		const head = this.#between;
		head.clear();
		head.append(MAGIC);
		head.int(2);
		for (const text of ["avro.codec", known.name, "avro.schema", this.#schema]) {
			head.int(text.length);
			head.text(text);
		}
		head.u8(0);
		head.append(this.#sync);
		this.output.append(head.view());
	}

	protected override writeRow(columns: readonly Column[], row: number): void {
		if (this.#values.length >= this.settings.avro.syncInterval) this.#writeValues();
		for (let i = 0; i < columns.length; i++) this.#writers[i]!(columns[i]!, row);
		this.#rows++;
	}

	#writeValues(): void {
		const { output } = this;
		const block = codecs[this.settings.avro.codec]!.compress(this.#values.view());
		const sizes = this.#between;
		sizes.clear();
		sizes.int(this.#rows);
		sizes.int(block.length);
		output.append(sizes.view());
		output.append(block);
		output.append(this.#sync);
		this.#values.clear();
		this.#rows = 0;
	}

	/** There is always a last block, even without rows. */
	protected override writeEnd(): void {
		this.#writeValues();
	}

	override reset(): void {
		super.reset();
		this.#values.clear();
		this.#rows = 0;
	}
}
