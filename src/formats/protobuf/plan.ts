import type { ByteString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { backQuote, quoteString } from "../../parser/quoting.ts";
import {
	type DataType,
	type EnumType,
	type IntegerType,
	isArray,
	isDateTime64,
	isDecimal,
	isEnum,
	isLowCardinality,
	isMap,
	isNullable,
	isTuple,
	TupleType,
	type TypeId,
} from "../../types/index.ts";
import type { ProtoField, ProtoMessage } from "./descriptors.ts";
import { kindName } from "./numbers.ts";

/** Finds out which columns go into which fields of a message. Reading and writing use the same plan. */

export interface FieldPlan {
	/** Places of the columns among those of the message. Several of them are fields of one message or of a list of messages. */
	readonly columns: readonly number[];
	readonly field: ProtoField;
	readonly value: ValuePlan;
}

export interface MessagePlan {
	/** By their numbers. */
	readonly fields: readonly FieldPlan[];
	/** The field that the message is in. */
	readonly parent: ProtoField | undefined;
}

export type ValuePlan =
	| { readonly kind: "value"; readonly column: ByteString; readonly type: DataType; readonly field: ProtoField }
	| { readonly kind: "nullable" | "low_cardinality" | "map" | "array"; readonly nested: ValuePlan }
	/** The elements are values of a repeated field. */
	| {
			readonly kind: "tuple";
			readonly column: ByteString;
			readonly type: TupleType;
			readonly field: ProtoField;
			readonly elements: readonly ValuePlan[];
	  }
	/** The elements are fields of a message. */
	| { readonly kind: "message"; readonly type: TupleType; readonly message: MessagePlan }
	/** Each column is a field of a message. */
	| { readonly kind: "columns"; readonly message: MessagePlan }
	/** Each column has the arrays of one field of a list of messages. */
	| { readonly kind: "arrays"; readonly names: readonly ByteString[]; readonly message: MessagePlan };

/** The places of the columns that no field is for. */
export function missingColumns({ fields }: MessagePlan, count: number): number[] {
	const used = new Set(fields.flatMap(({ columns }) => columns));
	return Array.from({ length: count }, (_, i) => i).filter((i) => !used.has(i));
}

/** Letters are compared without their case, and a point is like an underscore. */
const plain = (name: ByteString): ByteString => name.replace(/[A-Z]+/g, (letters) => letters.toLowerCase()).replaceAll(".", "_");

/** The name that Proton's code has for the type of the values in a column. */
export function valueTypeName(type: DataType): string {
	if (type.id === "bool") return "uint8";
	return type.id === "interval" ? "int64" : type.id;
}

/** What errors call the type of a value: dates and enums are the integers that they consist of. */
export function castTypeName(type: DataType): string {
	if (isDecimal(type) || isDateTime64(type) || type.id === "ipv4") return type.id;
	if (type.id === "string" || type.id === "fixed_string") return "string";
	return kindName((type as IntegerType).kind);
}

const integers: ReadonlySet<TypeId> = new Set<TypeId>([
	...(["bool", "uint8", "uint16", "uint32", "uint64", "uint128", "uint256"] as const),
	...(["int8", "int16", "int32", "int64", "int128", "int256", "interval"] as const),
]);

export const isText = ({ kind }: ProtoField): boolean => kind === "string" || kind === "bytes";
const isMessage = ({ kind }: ProtoField): boolean => kind === "message" || kind === "group";

/** The name of a type for the error if a field cannot have its values; nothing if it can. */
function refusedName(type: DataType, field: ProtoField): string | undefined {
	const { kind } = field;
	const { id } = type;
	const isOneOf = (...kinds: string[]): boolean => kinds.includes(kind);
	if (integers.has(id)) return isMessage(field) ? valueTypeName(type) : undefined;
	if (isDecimal(type) || isDateTime64(type)) {
		return isMessage(field) || kind === "enum" || (isDateTime64(type) && kind === "bool") ? id : undefined;
	}
	if (isEnum(type)) {
		if (isMessage(field)) return id === "enum8" ? "int8" : "int16";
		return isOneOf("float", "double", "bool") ? type.name : undefined;
	}
	switch (id) {
		case "float32":
		case "float64":
			return isMessage(field) || kind === "enum" ? id : undefined;
		case "string":
		case "fixed_string":
			return isMessage(field) ? id : undefined;
		case "date":
			return isMessage(field) ? "uint16" : isOneOf("bool", "enum") ? "date" : undefined;
		case "datetime":
			return isMessage(field) ? "uint32" : isOneOf("bool", "enum") ? "datetime" : undefined;
		case "ipv4":
			return isMessage(field) ? "ipv4" : isOneOf("bool", "enum") ? "Date" : undefined;
		case "uuid":
		case "ipv6":
		case "aggregate_function":
			return isText(field) ? undefined : id === "aggregate_function" ? type.name : id;
		default:
			throw new DbError("LOGICAL_ERROR", `Unknown data type: ${type.name}`);
	}
}

/** Pairs a number of a column's enum with the number of the value in the field's enum. */
export function pairsOfEnums(type: EnumType, field: ProtoField): (readonly [column: number, field: number])[] {
	const { values, fullName } = field.enum!;
	const byName = new Map(values.toReversed().map(({ name, number }) => [plain(name), number]));
	const pairs: [number, number][] = [];
	const unknown: number[] = [];
	for (const [name, number] of type.values) {
		const found = byName.get(plain(name));
		if (found === undefined) unknown.push(number);
		else pairs.push([number, found]);
	}
	for (const number of unknown) if (values.some((value) => value.number === number)) pairs.push([number, number]);
	if (pairs.length === 0 && type.values.length > 0 && values.length > 0) {
		throw new DbError(
			"DATA_TYPE_INCOMPATIBLE_WITH_PROTOBUF_FIELD",
			`Couldn't find mapping between data type ${type.name} and the enum ${quoteString(fullName)} in the protobuf schema`,
		);
	}
	return pairs;
}

const quotedName = ({ fullName }: ProtoField): string => quoteString(fullName);

function notRepeated(field: ProtoField, column: ByteString): never {
	throw new DbError(
		"PROTOBUF_FIELD_NOT_REPEATED",
		field.isRepeated
			? `The field ${quotedName(field)} is repeated but the level of repeatedness is not enough to serialize a multidimensional array from the column ${backQuote(column)}. It's recommended to make the parent field repeated as well.`
			: `The field ${quotedName(field)} must be repeated in the protobuf schema to match the column ${backQuote(column)}`,
	);
}

const nameList = (names: readonly ByteString[]): string => names.join(", ");
const fieldList = ({ fields }: ProtoMessage): string => nameList(fields.map(({ name }) => name));

/** What is left of the name of a column behind that of a field; nothing if it is for another field. */
function suffixOf(column: ByteString, field: ProtoField): ByteString | undefined {
	const name = plain(column);
	const names = [plain(field.name)];
	if (field.owner!.isMapEntry) names.unshift(...(field.number === 1 ? ["keys", "key"] : field.number === 2 ? ["values", "value"] : []));
	const { length } = names.find((one) => name.startsWith(one)) ?? "";
	if (length === column.length) return "";
	if (length === 0 || column.length < length + 2 || !field.message || name[length] !== "_") return undefined;
	return column.slice(length + 1);
}

class Planner {
	readonly #isForWriting: boolean;
	/** Messages that hold one value are read and written as this value. */
	readonly #opensWrappers: boolean;

	constructor(isForWriting: boolean, opensWrappers: boolean) {
		this.#isForWriting = isForWriting;
		this.#opensWrappers = opensWrappers;
	}

	/** Fields that a column can be for, with what is left of its name for the message in them. */
	#fieldsFor(column: ByteString, { fields }: ProtoMessage): (readonly [field: ProtoField, suffix: ByteString])[] {
		const found = fields.flatMap((field) => {
			const suffix = suffixOf(column, field);
			return suffix === undefined ? [] : [[field, suffix] as const];
		});
		const exact = found.filter(([, suffix]) => suffix === "");
		if (exact.length === 0) return found.sort((a, b) => a[1].length - b[1].length);
		const isOpened = (field: ProtoField): boolean => this.#opensWrappers && field.message?.isWrapper === true;
		return exact.map(([field]) => [field, isOpened(field) ? field.message!.fields[0]!.name : ""]);
	}

	/** `isSelection` means that a message gets only the columns that it uses. Gives nothing if there are none. */
	message(
		names: readonly ByteString[],
		types: readonly DataType[],
		message: ProtoMessage,
		parent: ProtoField | undefined,
		isSelection: boolean,
	): { plan: MessagePlan; used: number[] } | undefined {
		const fields: FieldPlan[] = [];
		const columnOf = new Map<ProtoField, ByteString>();
		const used: number[] = [];
		const add = (column: ByteString, columns: number[], field: ProtoField, value: ValuePlan): void => {
			const other = columnOf.get(field);
			if (other !== undefined) {
				throw new DbError(
					"MULTIPLE_COLUMNS_SERIALIZED_TO_SAME_PROTOBUF_FIELD",
					`Multiple columns (${backQuote(other)}, ${backQuote(column)}) cannot be serialized to a single protobuf field ${quotedName(field)}`,
				);
			}
			fields.push({ columns: isSelection ? columns.map((_column, i) => used.length + i) : columns, field, value });
			used.push(...columns);
			columnOf.set(field, column);
		};
		for (const [i, name] of names.entries()) {
			if (used.includes(i)) continue;
			const candidates = this.#fieldsFor(name, message);
			const [first] = candidates;
			if (candidates.length === 1 && first![1] === "") {
				const [field] = first!;
				add(name, [i], field, this.#value(name, types[i]!, field, field.isRepeated));
				continue;
			}
			for (const [field, suffix] of candidates) {
				if (suffix === "") continue;
				const group = names.flatMap((other, j) => {
					if (j <= i) return j === i ? [{ index: j, name: suffix, type: types[j]! }] : [];
					const rest = used.includes(j) ? undefined : suffixOf(other, field);
					return rest === undefined ? [] : [{ index: j, name: rest, type: types[j]! }];
				});
				const found = this.#nested(group, field);
				if (!found) continue;
				add(
					name,
					found.used.map((j) => found.group[j]!.index),
					field,
					found.value,
				);
				break;
			}
		}
		if (this.#isForWriting) {
			const required = message.fields.find((field) => field.label === "required" && !columnOf.has(field));
			if (required) {
				throw new DbError("NO_COLUMN_SERIALIZED_TO_REQUIRED_PROTOBUF_FIELD", `Field ${quotedName(required)} is required to be set`);
			}
		}
		if (fields.length === 0) return undefined;
		return { plan: { fields: fields.sort((a, b) => a.field.number - b.field.number), parent }, used };
	}

	/** Several columns for the message in one field, or for a list of messages if the columns are arrays. */
	#nested(
		columns: readonly { index: number; name: ByteString; type: DataType }[],
		field: ProtoField,
	): { value: ValuePlan; used: number[]; group: readonly { index: number }[] } | undefined {
		const message = (group: typeof columns, types: readonly DataType[]): { plan: MessagePlan; used: number[] } | undefined =>
			this.message(
				group.map(({ name }) => name),
				types,
				field.message!,
				field,
				true,
			);
		const arrays = field.isRepeated ? columns.filter(({ type }) => isArray(type)) : [];
		try {
			const found = message(
				columns,
				columns.map(({ type }) => type),
			);
			if (found) return { value: { kind: "columns", message: found.plan }, used: found.used, group: columns };
		} catch (error) {
			if (arrays.length === 0 || !(error instanceof DbError) || error.codeName !== "PROTOBUF_FIELD_NOT_REPEATED") throw error;
		}
		const found =
			arrays.length > 0 &&
			message(
				arrays,
				arrays.map(({ type }) => (isArray(type) ? type.nested : type)),
			);
		if (!found) return undefined;
		const names = found.used.map((j) => arrays[j]!.name);
		return { value: { kind: "arrays", names, message: found.plan }, used: found.used, group: arrays };
	}

	#value(column: ByteString, type: DataType, field: ProtoField, canRepeat: boolean): ValuePlan {
		if (isNullable(type) || isLowCardinality(type)) return { kind: type.id, nested: this.#value(column, type.nested, field, canRepeat) };
		if (isMap(type)) {
			// Maps are arrays of pairs.
			if (!canRepeat) notRepeated(field, column);
			const pairs = new TupleType([type.key, type.value], ["keys", "values"]);
			return { kind: "map", nested: { kind: "array", nested: this.#value(column, pairs, field, false) } };
		}
		if (isArray(type)) {
			if (!canRepeat) notRepeated(field, column);
			return { kind: "array", nested: this.#value(column, type.nested, field, false) };
		}
		if (isTuple(type)) return this.#tuple(column, type, field, canRepeat);
		const refused = refusedName(type, field);
		if (refused !== undefined) {
			throw new DbError(
				"DATA_TYPE_INCOMPATIBLE_WITH_PROTOBUF_FIELD",
				`The column ${quoteString(column)} (${refused}) cannot be serialized to the field ${quotedName(field)} (${field.kind}) due to their types are not compatible`,
			);
		}
		if (isEnum(type) && field.enum) pairsOfEnums(type, field);
		return { kind: "value", column, type, field };
	}

	#tuple(column: ByteString, type: TupleType, field: ProtoField, canRepeat: boolean): ValuePlan {
		const { elements, names, hasNames } = type;
		if (hasNames && field.message) {
			const found = this.message(names, elements, field.message, field, false);
			if (found) return { kind: "message", type, message: found.plan };
			throw new DbError(
				"NO_COLUMNS_SERIALIZED_TO_PROTOBUF_FIELDS",
				`Not found matches between the names of the tuple's elements (${nameList(names)}) and the fields (${fieldList(field.message)}) of the message ${quoteString(field.message.fullName)} in the protobuf schema`,
			);
		}
		if (!canRepeat && elements.length > 1) notRepeated(field, column);
		return { kind: "tuple", column, type, field, elements: elements.map((element) => this.#value(column, element, field, false)) };
	}
}

/** Makes the plan for the columns of a header. */
export function planFor(
	names: readonly ByteString[],
	types: readonly DataType[],
	message: ProtoMessage,
	options: { readonly isForWriting: boolean; readonly opensWrappers: boolean },
): MessagePlan {
	const found = new Planner(options.isForWriting, options.opensWrappers).message(names, types, message, undefined, false);
	if (!found) {
		throw new DbError(
			"NO_COLUMNS_SERIALIZED_TO_PROTOBUF_FIELDS",
			`Not found matches between the names of the columns (${nameList(names)}) and the fields (${fieldList(message)}) of the message ${quoteString(message.fullName)} in the protobuf schema`,
		);
	}
	return found.plan;
}

const classNames: Readonly<Partial<Record<TypeId, string>>> = {
	date: "Date",
	ipv4: "Date",
	datetime: "DateTime",
	uuid: "UUID",
	ipv6: "ipv6",
	aggregate_function: "AggregateFunction",
	string: "String<>",
	fixed_string: "String<fixed>",
};

function classOf(type: DataType): string {
	const known = classNames[type.id];
	if (known) return known;
	if (isEnum(type)) return `Enum<${type.id === "enum8" ? "int8" : "int16"}>`;
	return `${isDecimal(type) || isDateTime64(type) ? "Decimal" : "Number"}<${valueTypeName(type)}>`;
}

const wrapperNames = { nullable: "Nullable", low_cardinality: "LowCardinality", map: "Map", array: "Array" } as const;

/** Shows a plan as a tree, for errors. */
export function describePlan(plan: ValuePlan | MessagePlan, depth = 0): string {
	const indent = "    ".repeat(depth);
	const place = (field: ProtoField): string => `field ${quotedName(field)} (${field.kind})`;
	if (!("kind" in plan)) {
		const count = plan.fields.reduce((sum, { columns }) => sum + columns.length, 0);
		const fields = plan.fields.map(
			({ columns, value }) => `\n${indent}    Columns #${columns.join(", ")} ->\n${describePlan(value, depth + 2)}`,
		);
		return `${indent}ProtobufSerializerMessage: ${count} columns ->${plan.parent ? ` ${place(plan.parent)}` : ""}${fields.join("")}`;
	}
	switch (plan.kind) {
		case "value":
			return `${indent}ProtobufSerializer${classOf(plan.type)}: column ${quoteString(plan.column)} -> ${place(plan.field)}\n`;
		case "tuple": {
			const { column, type, field, elements } = plan;
			const head = `ProtobufSerializerTupleAsArray: column ${quoteString(column)} (${type.name}) -> ${place(field)} ->\n`;
			return `${indent}${head}${elements.map((element) => describePlan(element, depth + 1)).join("")}`;
		}
		case "message":
			return `${indent}ProtobufSerializerTupleAsNestedMessage ->\n${describePlan(plan.message, depth + 1)}`;
		case "columns":
			return describePlan(plan.message, depth);
		case "arrays": {
			const names = plan.names.map((name, i) => `#${i} ${quoteString(name)}`).join(", ");
			const head = `ProtobufSerializerFlattenedNestedAsArrayOfNestedMessages: columns ${names} -> ${place(plan.message.parent!)} ->\n`;
			return `${indent}${head}${describePlan(plan.message, depth + 1)}`;
		}
		default:
			return `${indent}ProtobufSerializer${wrapperNames[plan.kind]} ->\n${describePlan(plan.nested, depth + 1)}`;
	}
}
