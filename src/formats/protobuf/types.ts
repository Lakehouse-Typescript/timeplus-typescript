import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { ArrayType, type DataType, EnumType, MapType, TupleType, types } from "../../types/index.ts";
import type { ProtoField, ProtoMessage } from "./descriptors.ts";
import type { FieldKind } from "./syntax.ts";

/** Finds out which columns the values of a message can be read into. */

const simpleTypes: Readonly<Partial<Record<FieldKind, DataType>>> = {
	int32: types.int32,
	sint32: types.int32,
	sfixed32: types.int32,
	int64: types.int64,
	sint64: types.int64,
	sfixed64: types.int64,
	uint32: types.uint32,
	fixed32: types.uint32,
	uint64: types.uint64,
	fixed64: types.uint64,
	bool: types.uint8,
	float: types.float32,
	double: types.float64,
	string: types.string,
	bytes: types.string,
};

const unsupported = (message: string): DbError => new DbError("BAD_ARGUMENTS", message);

interface Column {
	readonly name: string;
	readonly type: DataType;
}

/** Gives nothing for fields without a type, if they may be left out. */
function columnOf(field: ProtoField, skips: boolean, around: readonly ProtoMessage[], canRepeat = true): Column | undefined {
	const { name } = field;
	if (canRepeat && field.isRepeated) {
		const element = columnOf(field, skips, around, false);
		if (!element) return undefined;
		if (!field.isMap) return { name: element.name, type: new ArrayType(element.type) };
		const { elements } = element.type as TupleType;
		return elements.length === 2 ? { name: element.name, type: new MapType(elements[0]!, elements[1]!) } : undefined;
	}
	const simple = simpleTypes[field.kind];
	if (simple) return { name, type: simple };
	const refuse = (message: string): undefined => {
		if (!skips) throw unsupported(message);
		return undefined;
	};
	if (field.enum) {
		const { values } = field.enum;
		if (values.length === 0) return refuse("Empty enum field");
		const most = Math.max(...values.map(({ number }) => Math.abs(number)));
		if (most >= 32768) return refuse("proton supports only 8-bit and 16-bit enums");
		return {
			name,
			type: new EnumType(
				most < 128 ? "enum8" : "enum16",
				values.map((value) => [value.name, value.number]),
			),
		};
	}
	const message = field.message!;
	const { fields } = message;
	if (around.includes(message)) {
		throw new DbError("TOO_DEEP_RECURSION", `The message '${message.fullName}' contains itself, so that there is no type for it`);
	}
	if (fields.length === 0) return refuse("Empty messages are not supported");
	const inside = [...around, message];
	if (fields.length === 1) {
		const only = columnOf(fields[0]!, skips, inside);
		return only && { name: `${name}_${only.name}`, type: only.type };
	}
	const columns = fields.flatMap((inner) => columnOf(inner, skips, inside) ?? []);
	if (columns.length === 0) return undefined;
	return {
		name,
		type: new TupleType(
			columns.map(({ type }) => type),
			columns.map((column) => column.name),
		),
	};
}

/** The columns for the fields of a message. */
export function headerOfMessage(message: ProtoMessage, skipsUnsupported: boolean): Header {
	const columns = message.fields.flatMap((field) => columnOf(field, skipsUnsupported, [message]) ?? []);
	if (columns.length === 0) {
		throw unsupported("Cannot convert Protobuf schema to ClickHouse table schema, all fields have unsupported types");
	}
	return columns;
}
