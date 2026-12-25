import type { Column, ColumnArray } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import type { ByteString } from "../../common/bstr.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import {
	ArrayType,
	type DataType,
	type DateTime64Type,
	type DecimalType,
	type EnumType,
	type FixedStringType,
	type LowCardinalityType,
	type MapType,
	type NullableType,
	type TupleType,
	type TypeId,
} from "../../types/index.ts";
import type { OutputFormat } from "../output-format.ts";
import { hasRegistry, noSubject, registryOf } from "../schema-registry.ts";
import {
	AvroEncoder,
	arrayWriter,
	enumWriter,
	longWriter,
	lowCardinalityWriter,
	mapWriter,
	nullableWriter,
	simpleWriter,
	tupleWriter,
	type ValueWriter,
} from "./encoder.ts";
import { avroError } from "./errors.ts";
import { parseRegistered, schemaOfSettings } from "./input.ts";
import { AvroFileOutput, AvroOutput } from "./output.ts";
import { type AvroNode, type AvroType, resolved } from "./schema.ts";

/** Writes messages of Avro with a given schema, one for each row. */

const mismatch = (text: string): DbError => new DbError("TYPE_MISMATCH", text);
const join = (path: string, name: string): string => (path === "" ? name : `${path}.${name}`);
/** The part of a path that stands for a branch of a union. */
const branchName = ({ name, type }: AvroNode): string => name?.simple ?? type;

const smallInts: readonly TypeId[] = ["int8", "int16", "int32", "uint8", "uint16", "uint32"];
const longInts: readonly TypeId[] = ["int64", "uint64"];
const texts: readonly TypeId[] = ["string", "fixed_string"];

/** The types that choose a branch of a union. */
const typesOfBranches: Readonly<Partial<Record<AvroType, readonly TypeId[]>>> = {
	string: texts,
	bytes: texts,
	fixed: ["fixed_string"],
	int: [...smallInts, "bool"],
	long: longInts,
	float: ["float32"],
	double: ["float32", "float64"],
	boolean: ["bool"],
	null: ["nothing"],
	record: ["tuple"],
	enum: ["enum8", "enum16"],
	array: ["array"],
	map: ["map"],
};

/** What the types without parameters have to be written as. */
const expectedTypes: Readonly<Partial<Record<TypeId, readonly [text: string, ...types: AvroType[]]>>> = {
	bool: ["boolean", "boolean"],
	uint8: ["int", "int", "long"],
	uint16: ["int", "int", "long"],
	uint32: ["int", "int", "long"],
	int8: ["int", "int", "long"],
	int16: ["int", "int", "long"],
	int32: ["int", "int", "long"],
	datetime: ["int", "int", "long"],
	uint64: ["long", "long"],
	int64: ["long", "long"],
	float32: ["float", "float"],
	float64: ["double", "double"],
	string: ["string or bytes", "string", "bytes"],
	fixed_string: ["fixed", "fixed"],
	nothing: ["null", "null"],
	decimal32: ["bytes", "bytes"],
	decimal64: ["bytes", "bytes"],
	decimal128: ["bytes", "bytes"],
	decimal256: ["bytes", "bytes"],
};

/** Names of logical types as errors have them. */
const logicalName = ({ logical }: AvroNode): string => logical?.name.replace("-", "_").toUpperCase() ?? "NONE";

function checkDecimal(type: DecimalType, node: AvroNode): void {
	const start = `Type \`${type.name}\` requires \`decimal\` logical type`;
	const { logical } = node;
	if (logical?.name !== "decimal") throw mismatch(`${start}, but got ${logicalName(node)}`);
	if (type.scale !== logical.scale) throw mismatch(`${start} with scale = ${type.scale}, but got ${logical.scale}`);
	if (type.precision !== logical.precision) throw mismatch(`${start} with precision = ${type.precision}, but got ${logical.precision}`);
}

function checkTime({ scale }: DateTime64Type, node: AvroNode): void {
	const expected = scale === 3 ? "timestamp-millis" : scale === 6 ? "timestamp-micros" : undefined;
	if (expected && node.logical?.name !== expected) {
		throw mismatch(`Type \`datetime64\` with scale ${scale} requires \`${expected}\` logical type, but got ${logicalName(node)}`);
	}
}

function checkEnum({ id, values }: EnumType, { names }: AvroNode): void {
	if (values.length !== names.length) {
		throw mismatch(`Expected an ${id} type with ${names.length} values, but got ${values.length}`);
	}
	for (const [i, name] of names.entries()) {
		const [found] = values[i]!;
		if (found !== name) throw mismatch(`Expected the number ${i} value of the enum has name ${name}, but got ${found}`);
	}
}

/** Fails as soon as there is a value. */
const failing = (text: string): ValueWriter => {
	return () => {
		throw avroError(text);
	};
};

/** A column that can be written, or what is in its arrays. */
interface Source {
	readonly name: string;
	readonly type: DataType;
	readonly place: number;
}

type RowWriter = (columns: readonly Column[], row: number) => void;

interface Action {
	readonly write: RowWriter;
	/** The places of the columns that are written. */
	readonly places: readonly number[];
}

const startsWith = ({ name }: Source, path: string): boolean => name.startsWith(path);

/** Writes the columns of a header to the fields of a schema. */
export class RecordWriter {
	readonly #out: AvroEncoder;
	readonly #fields: readonly Action[];

	constructor(header: Header, schema: AvroNode, out: AvroEncoder) {
		this.#out = out;
		if (schema.type !== "record") throw new DbError("INCOMPATIBLE_SCHEMA", "Unsupported schema, root element must be a record");
		const sources = header.map(({ name, type }, place): Source => ({ name, type, place }));
		this.#fields = schema.leaves.map((leaf, i) => {
			const action = this.#action(sources, leaf, schema.names[i]!);
			if (!action) throw new DbError("THERE_IS_NO_COLUMN", `Could not find column for field ${schema.names[i]} in the Avro schema`);
			return action;
		});
	}

	writeRow(columns: readonly Column[], row: number): void {
		for (const { write } of this.#fields) write(columns, row);
	}

	/** Writes the null that is the first branch of a union. */
	get #null(): Action {
		return { places: [], write: () => this.#out.int(0) };
	}

	/** Writes the number of a branch before the value. */
	#inBranch(branch: number | undefined, { places, write }: Action): Action {
		if (branch === undefined) return { places, write };
		const out = this.#out;
		return {
			places,
			write: (columns, row) => {
				out.int(branch);
				write(columns, row);
			},
		};
	}

	/** Finds the columns for a field; nothing if there are none. */
	#action(sources: readonly Source[], node: AvroNode, path: string, branch?: number): Action | undefined {
		if (node.type === "symbolic") {
			const target = resolved(node);
			if (sources.some((source) => startsWith(source, path))) return this.#action(sources, target, path, branch);
			return target.type === "union" && target.leaves[0]!.type === "null" ? this.#inBranch(branch, this.#null) : undefined;
		}
		const source = sources.find(({ name }) => name === path);
		if (source) {
			const { name, type, place } = source;
			try {
				const write = this.#writer(node, type);
				return this.#inBranch(branch, { places: [place], write: (columns, row) => write(columns[place]!, row) });
			} catch (error) {
				throw toDbError(error).addMessage(`column ${name}`);
			}
		}
		switch (node.type) {
			case "record": {
				const group = this.#group(node, path, (field, fieldPath) => this.#action(sources, field, fieldPath));
				return group && this.#inBranch(branch, group);
			}
			case "union":
				return this.#union(node, path, (leaf, leafPath, i) => this.#action(sources, leaf, leafPath, i));
			case "array": {
				const items = this.#items(sources, node.leaves[0]!, path);
				return items && this.#inBranch(branch, this.#array(items));
			}
			default:
				return undefined;
		}
	}

	#group({ leaves, names }: AvroNode, path: string, find: (field: AvroNode, path: string) => Action | undefined): Action | undefined {
		const fields: Action[] = [];
		for (const [i, leaf] of leaves.entries()) {
			const action = find(leaf, join(path, names[i]!));
			if (!action) return undefined;
			fields.push(action);
		}
		return {
			places: fields.flatMap(({ places }) => places),
			write: (columns, row) => {
				for (const { write } of fields) write(columns, row);
			},
		};
	}

	/** Only one of the branches may have columns. */
	#union(node: AvroNode, path: string, find: (leaf: AvroNode, path: string, branch: number) => Action | undefined): Action | undefined {
		let found: Action | undefined;
		for (const [i, leaf] of node.leaves.entries()) {
			const action = find(leaf, join(path, branchName(leaf)), i);
			if (!action) continue;
			if (found) {
				throw new DbError(
					"MULTIPLE_COLUMNS_SERIALIZED_TO_SAME_AVRO_FIELD",
					`Multiple columns were mapped to the same Avro union field ${branchName(node)}`,
				);
			}
			found = action;
		}
		return found ?? (node.leaves[0]!.type === "null" ? this.#null : undefined);
	}

	/** What is in an array of records or unions; its columns are arrays. */
	#items(sources: readonly Source[], node: AvroNode, path: string): Action | undefined {
		const itemsOf = (fieldPath: string): Source[] =>
			sources
				.filter((source) => startsWith(source, fieldPath))
				.map(({ name, type, place }) => {
					if (!(type instanceof ArrayType)) {
						throw mismatch(`Type \`${type.name}\` must map to Avro type array, but got ${node.type}: column ${name}`);
					}
					return { name, type: type.nested, place };
				});
		if (node.type === "record") return this.#group(node, path, (field, fieldPath) => this.#action(itemsOf(fieldPath), field, fieldPath));
		if (node.type !== "union") return undefined;
		return this.#union(node, path, (leaf, leafPath, i) => this.#action(itemsOf(leafPath), leaf, leafPath, i));
	}

	/** The arrays of all columns have the same size. */
	#array({ places, write }: Action): Action {
		const out = this.#out;
		const [first] = places;
		if (first === undefined) return { places, write: () => out.u8(0) };
		let known: readonly Column[] | undefined;
		let items: Column[] = [];
		return {
			places,
			write: (columns, row) => {
				if (known !== columns) {
					items = [];
					for (const place of places) items[place] = (columns[place] as ColumnArray).data;
					known = columns;
				}
				const { offsets } = columns[first] as ColumnArray;
				const end = offsets[row + 1]!;
				let i = offsets[row]!;
				if (end > i) out.int(end - i);
				for (; i < end; i++) write(items, i);
				out.u8(0);
			},
		};
	}

	/** Writes the values of a type to a field. */
	#writer(field: AvroNode, type: DataType): ValueWriter {
		const out = this.#out;
		if (type.id !== "nullable" && field.type === "union") {
			const branch = field.leaves.findIndex((leaf) => typesOfBranches[leaf.type]?.includes(type.id));
			if (branch >= 0) {
				const write = this.#plainWriter(field.leaves[branch]!, type);
				return (column, row) => {
					out.int(branch);
					write(column, row);
				};
			}
		}
		return this.#plainWriter(field, type);
	}

	#plainWriter(node: AvroNode, type: DataType): ValueWriter {
		const out = this.#out;
		const { id } = type;
		const wrong = (expected: string): DbError => mismatch(`Type \`${type.name}\` must map to Avro type ${expected}, but got ${node.type}`);
		const need = (expected: string, isRight: boolean): void => {
			if (!isRight) throw wrong(expected);
		};
		const expected = expectedTypes[id];
		if (expected) {
			const [text, ...allowed] = expected;
			need(text, allowed.includes(node.type));
			if (id.startsWith("decimal")) checkDecimal(type as DecimalType, node);
			if (text === "int" && node.type === "long") return failing("Invalid operation. Schema requires: Long, got: Int");
			if (id === "fixed_string") {
				const { width } = type as FixedStringType;
				if (width !== node.size) return failing(`Incorrect size. Expected: ${node.size} found ${width}`);
			}
			return simpleWriter(id, out)!;
		}
		switch (id) {
			case "low_cardinality":
				return lowCardinalityWriter(this.#writer(node, (type as LowCardinalityType).nested));
			case "nullable": {
				need("union", node.type === "union");
				if (node.leaves.length !== 2) throw mismatch("Type `nullable` must map to Avro type `union` which has 2 elements");
				const nullAt = node.leaves[1]!.type === "null" ? 1 : node.leaves[0]!.type === "null" ? 0 : undefined;
				if (nullAt === undefined) throw mismatch("Type `nullable` must map to Avro type `union` which contains `null`");
				return nullableWriter(this.#writer(node.leaves[1 - nullAt]!, (type as NullableType).nested), nullAt, out);
			}
			case "date":
			case "date32":
				need("int with logical type `date`", node.type === "int" && node.logical?.name === "date");
				return simpleWriter(id, out)!;
			case "datetime64":
				need("long", node.type === "long");
				checkTime(type as DateTime64Type, node);
				return longWriter(out);
			case "uuid":
				need("string with logical type `uuid`", node.type === "string" && node.logical?.name === "uuid");
				return simpleWriter(id, out)!;
			case "enum8":
			case "enum16":
				need("enum", node.type === "enum");
				checkEnum(type as EnumType, node);
				return enumWriter(type as EnumType, out);
			case "array":
				need("array", node.type === "array");
				return arrayWriter(this.#writer(node.leaves[0]!, (type as ArrayType).nested), out);
			case "tuple": {
				need("record", node.type === "record");
				const { elements } = type as TupleType;
				if (elements.length !== node.leaves.length) {
					throw mismatch(`Type \`${type.name}\` must map to an Avro record with ${elements.length} fields, but got ${node.leaves.length}`);
				}
				return tupleWriter(elements.map((element, i) => this.#writer(node.leaves[i]!, element)));
			}
			case "map": {
				need("map", node.type === "map");
				const { key, value } = type as MapType;
				if (!texts.includes(key.id)) throw mismatch(`Avro Maps only support string keys, got ${key.name}`);
				return mapWriter(keyWriter(key, out), this.#writer(node.leaves[1]!, value), out);
			}
			default:
				throw mismatch(`Cannot encode type ${type.name} to Avro type ${node.type}`);
		}
	}
}

/** Writes texts of all kinds with their size. */
function keyWriter(type: DataType, out: AvroEncoder): ValueWriter {
	const write = simpleWriter(type.id, out)!;
	if (type.id === "string") return write;
	const { width } = type as FixedStringType;
	return (column, row) => {
		out.int(width);
		write(column, row);
	};
}

class AvroMessageOutput extends AvroOutput {
	readonly #values = new AvroEncoder(1024);
	readonly #record: RecordWriter;
	readonly #id: number | undefined;

	/** Messages begin with the number of the schema if it is from a registry. */
	constructor(header: Header, settings: FormatSettings, schema: AvroNode, id?: number) {
		super(header, settings);
		this.#record = new RecordWriter(header, schema, this.#values);
		this.#id = id;
	}

	protected override writeRow(columns: readonly Column[], row: number): void {
		const values = this.#values;
		const id = this.#id;
		values.clear();
		if (id !== undefined) for (const byte of [0, id >>> 24, id >>> 16, id >>> 8, id]) values.u8(byte);
		this.#record.writeRow(columns, row);
		this.output.append(values.view());
	}
}

const fetchingSubject = (subject: ByteString): string => `while fetching schema for subject ${subject}`;

export function createAvroOutput(header: Header, settings: FormatSettings): OutputFormat {
	const hasSchema = settings.schema.formatSchema !== "";
	if (!hasRegistry(settings)) {
		return hasSchema ? new AvroMessageOutput(header, settings, schemaOfSettings(settings)) : new AvroFileOutput(header, settings);
	}
	if (hasSchema) {
		throw new DbError("INVALID_SETTING_VALUE", "schema_registry_url and format_schema cannot be used at the same time");
	}
	const { subject } = settings.registry;
	const registry = registryOf(settings);
	const known = registry.knownOf(subject);
	if (!known) throw noSubject(subject);
	return new AvroMessageOutput(header, settings, parseRegistered(registry, known.id, known.schema, fetchingSubject(subject)), known.id);
}

/** Fetches the schema that an output needs, if it is on a server. */
export async function prepareAvroOutput(settings: FormatSettings): Promise<void> {
	const { subject, refreshes } = settings.registry;
	if (hasRegistry(settings)) await registryOf(settings).latestOf(subject, refreshes);
}
