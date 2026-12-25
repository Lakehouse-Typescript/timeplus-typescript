import type { NameAndType } from "../../../common/block.ts";
import type { ByteString } from "../../../common/bstr.ts";
import { DbError } from "../../../common/errors.ts";
import { libraryError } from "../../../formats/arrow/errors.ts";
import {
	ArrayType,
	type DataType,
	type DateTime64Type,
	type DecimalType,
	type FixedStringType,
	MapType,
	makeNullable,
	type NullableType,
	parseType,
	TupleType,
	type TypeId,
} from "../../../types/index.ts";

/** The types of Iceberg, and which of ours they are. */

export interface IcebergField {
	readonly id: number;
	readonly name: ByteString;
	readonly required: boolean;
	readonly type: IcebergType;
}

export interface StructType {
	readonly type: "struct";
	readonly fields: readonly IcebergField[];
}

interface ListType {
	readonly type: "list";
	readonly "element-id": number;
	readonly element: IcebergType;
	readonly "element-required": boolean;
}

interface MapOfType {
	readonly type: "map";
	readonly "key-id": number;
	readonly key: IcebergType;
	readonly "value-id": number;
	readonly value: IcebergType;
	readonly "value-required": boolean;
}

export type IcebergType = string | StructType | ListType | MapOfType;

export type IcebergSchema = StructType & { readonly "schema-id"?: number };

const wrong = (message: string): DbError => new DbError("BAD_ARGUMENTS", message);

const simpleTypes: Readonly<Record<string, string>> = {
	boolean: "bool",
	int: "int32",
	long: "int64",
	float: "float32",
	double: "float64",
	date: "date",
	time: "int64",
	timestamp: "datetime64(6)",
	timestamptz: "datetime64(6, 'UTC')",
	string: "string",
	binary: "string",
	uuid: "uuid",
};

function simpleType(name: string): DataType {
	const text = Object.hasOwn(simpleTypes, name) ? simpleTypes[name] : undefined;
	if (text) return parseType(text);
	const size = /^fixed\[(\d+)\]$/.exec(name)?.[1];
	if (size) return parseType(`fixed_string(${size})`);
	const [, precision, scale] = /^decimal\((\d+)\s*,\s*(\d+)\)$/.exec(name) ?? [];
	if (precision) return parseType(`decimal(${precision}, ${scale})`);
	throw wrong(`Unknown Iceberg type: ${name}`);
}

function typeOf(type: IcebergType, isRequired: boolean): DataType {
	if (typeof type === "string") return isRequired ? simpleType(type) : makeNullable(simpleType(type));
	switch (type?.type) {
		case "list":
			return new ArrayType(typeOf(type.element, type["element-required"]));
		case "map":
			return new MapType(typeOf(type.key, true), typeOf(type.value, type["value-required"]));
		case "struct": {
			const elements = type.fields.map((field) => typeOf(field.type, field.required));
			const names = type.fields.map(({ name }) => name);
			return new TupleType(elements, names);
		}
		default: {
			const { type: name } = (type ?? {}) as { type?: unknown };
			throw wrong(typeof name === "string" ? `Unknown Iceberg type: ${name}` : `Unexpected 'type' field: ${JSON.stringify(type)}`);
		}
	}
}

/** The columns that a table has here. */
export const columnsOfSchema = ({ fields }: IcebergSchema): NameAndType[] =>
	fields.map(({ name, type, required }) => ({ name, type: typeOf(type, required) }));

/** The numbers of all fields by their names, with those around them: `a`, `a.element`, `m.key`, `m.value`, `t.x`. */
export function fieldIds({ fields }: StructType): Map<ByteString, number> {
	const found = new Map<ByteString, number>();
	const add = (path: ByteString, id: number, type: IcebergType): void => {
		found.set(path, id);
		if (typeof type === "string") return;
		if (type.type === "struct") for (const field of type.fields) add(`${path}.${field.name}`, field.id, field.type);
		else if (type.type === "list") add(`${path}.element`, type["element-id"], type.element);
		else {
			add(`${path}.key`, type["key-id"], type.key);
			add(`${path}.value`, type["value-id"], type.value);
		}
	};
	for (const { name, id, type } of fields) add(name, id, type);
	return found;
}

const own: Partial<Record<TypeId, string>> = {
	int32: "int",
	int64: "long",
	float32: "float",
	float64: "double",
	string: "string",
	date: "date",
	uuid: "uuid",
};

const unfit = (message: string): DbError => new DbError("CANNOT_CONVERT_TYPE", message);
const isRequired = ({ id }: DataType): boolean => id !== "nullable";

/** The type that a new table gets for one of ours. `nextId` numbers the fields. */
function icebergType(type: DataType, nextId: () => number): IcebergType {
	const { id, name } = type;
	const simple = own[id];
	if (simple) return simple;
	const format = "Iceberg table format does not support";
	if (id === "bool" || id.startsWith("uint")) throw unfit(`${format} unsigned integer types`);
	if (id === "int8" || id === "int16") throw unfit(`${format} signed integer types less than 32-bit`);
	if (id === "int128" || id === "int256") throw unfit(`${format} signed integer types bigger than 64-bit`);
	switch (id) {
		case "decimal32":
		case "decimal64":
		case "decimal128":
		case "decimal256": {
			const { precision, scale } = type as DecimalType;
			return `decimal(${precision}, ${scale})`;
		}
		case "fixed_string":
			return `fixed[${(type as FixedStringType).width}]`;
		case "date32":
			throw unfit("Please use date instead of date32");
		case "datetime":
			throw unfit("Please use datetime64 instead of datetime");
		case "datetime64": {
			const { scale } = type as DateTime64Type;
			if (scale > 6) throw unfit(`${name} with scale greater than 6 is not supported, used scale: ${scale}`);
			return "timestamptz";
		}
		case "nullable":
			return icebergType((type as NullableType).nested, nextId);
		case "array": {
			const { nested } = type as ArrayType;
			const elementId = nextId();
			return { type: "list", "element-id": elementId, "element-required": isRequired(nested), element: icebergType(nested, nextId) };
		}
		case "map": {
			const { key, value } = type as MapType;
			const keyId = nextId();
			const keyType = icebergType(key, nextId);
			const valueId = nextId();
			const valueType = icebergType(value, nextId);
			return {
				type: "map",
				"key-id": keyId,
				key: keyType,
				"value-id": valueId,
				"value-required": isRequired(value),
				value: valueType,
			};
		}
		case "tuple": {
			const { elements, names } = type as TupleType;
			const fields = elements.map((element, i) => ({ name: names[i]!, type: element }));
			return structOf(fields, nextId);
		}
		case "low_cardinality":
			throw libraryError("std::runtime_error", `Complex type should have been handled earlier: ${name}`);
		default:
			throw unfit(`${format} type: ${name}`);
	}
}

function structOf(columns: readonly NameAndType[], nextId: () => number): StructType {
	const fields = columns.map(({ name, type }) => {
		const id = nextId();
		return { id, name, required: isRequired(type), type: icebergType(type, nextId) };
	});
	return { type: "struct", fields };
}

/** The schema of a new table with these columns. */
export function schemaOfColumns(columns: readonly NameAndType[]): StructType {
	let last = 0;
	return structOf(columns, () => ++last);
}
