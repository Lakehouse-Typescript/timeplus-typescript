/** Schemas of other formats for the columns of a table, and the streams of a type. */

import { LibcxxMap } from "../../aggregates/hash-map-order.ts";
import { ArrayBuilder, ColumnConst, ColumnString, StringBuilder } from "../../columns/index.ts";
import type { ByteString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { parseColumns } from "../../parser/index.ts";
import { getSerialization } from "../../serialization/index.ts";
import type { SubstreamPath } from "../../serialization/serialization.ts";
import {
	ArrayType,
	type DataType,
	type EnumType,
	isArray,
	isEnum,
	isLowCardinality,
	isMap,
	isNullable,
	isTuple,
	makeNullable,
	makeType,
	parseType,
	TupleType,
	types,
} from "../../types/index.ts";
import { register } from "../core/define.ts";
import { type Argument, constantValue, type FunctionDefinition } from "../function.ts";

interface Field {
	readonly name: ByteString;
	readonly type: DataType;
}

/** The columns in a text such as `a int, b nested(c string)`. */
function readColumns(structure: ByteString, allNullable: boolean): Field[] {
	const fields = parseColumns(structure).flatMap(({ name, type: node, nullable }): Field[] => {
		if (!node) throw new DbError("BAD_ARGUMENTS", `Column ${name} needs a type`);
		const own = makeType(node);
		if (nullable !== undefined && isNullable(own)) {
			throw new DbError("ILLEGAL_SYNTAX_FOR_DATA_TYPE", "Can't use [NOT] NULL modifier with Nullable type");
		}
		const type = (nullable ?? allNullable) ? makeNullable(own) : own;
		if (!isArray(type) || !isTuple(type.nested) || !type.nested.hasNames) return [{ name, type }];
		const { elements, names } = type.nested;
		return elements.map((element, i) => ({ name: `${name}.${names[i]}`, type: new ArrayType(element) }));
	});
	const known = new Set<string>();
	for (const { name } of fields) {
		if (known.has(name)) throw new DbError("ILLEGAL_COLUMN", `Cannot add column ${name}: column with this name already exists`);
		known.add(name);
	}
	return fields;
}

/** Makes one tuple `a` out of `a_b` and `a.c`. */
function collectNested(fields: readonly Field[]): Field[] {
	const result: Field[] = [];
	const nested = new LibcxxMap<Field[]>();
	for (const field of fields) {
		const [, first, rest] = /^([^_.]*)[_.]?(.*)$/s.exec(field.name)!;
		if (!rest) result.push(field);
		else {
			const inner = { name: rest, type: field.type };
			const known = nested.get(first!);
			if (known) known.push(inner);
			else nested.add(first!, [inner]);
		}
	}
	for (const [name, inner] of nested.entries()) {
		result.push({
			name: name as string,
			type: new TupleType(
				inner.map(({ type }) => type),
				inner.map((field) => field.name),
			),
		});
	}
	return result;
}

function fieldsOf({ elements, names, hasNames }: TupleType): Field[] {
	return collectNested(elements.map((type, i) => ({ name: hasNames ? names[i]! : `e${i + 1}`, type })));
}

const lower = (text: string): string => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
const capital = (text: string): string => text.replace(/^[a-z]/, (letter) => letter.toUpperCase());

/** Collects the lines of a schema. */
class SchemaWriter {
	text = "";
	#depth = 0;

	line(text: string): void {
		this.text += `${"    ".repeat(this.#depth)}${text}\n`;
	}

	block(title: string, write: () => void): void {
		this.line(title);
		this.line("{");
		this.#depth++;
		write();
		this.#depth--;
		this.line("}");
	}
}

/** What the two kinds of schemas have in common: definitions stand in front of the field that uses them. */
abstract class Schema {
	protected readonly out = new SchemaWriter();
	protected abstract readonly message: string;
	protected abstract readonly simple: Readonly<Record<string, string>>;

	/** Writes what a type needs and gives its name. */
	protected abstract typeName(type: DataType, name: ByteString): string;
	protected abstract writeFields(fields: readonly Field[]): void;
	protected abstract enumValue(name: ByteString, index: number): string;
	protected abstract missing(type: DataType): string;

	write(name: ByteString, fields: readonly Field[]): string {
		this.out.block(`${this.message} ${capital(name)}`, () => this.writeFields(collectNested(fields)));
		return this.out.text.trimEnd();
	}

	/** Types that both kinds treat the same. */
	protected commonName(type: DataType, name: ByteString): string {
		const title = capital(name);
		if (isLowCardinality(type)) return this.typeName(type.nested, name);
		if (isTuple(type)) {
			this.out.block(`${this.message} ${title}`, () => this.writeFields(fieldsOf(type)));
			return title;
		}
		if (isEnum(type)) {
			this.out.block(`enum ${title}`, () => {
				(type as EnumType).values.forEach(([value], i) => {
					this.out.line(this.enumValue(value, i));
				});
			});
			return title;
		}
		const found = this.simple[type.id];
		if (!found) throw new DbError("BAD_ARGUMENTS", this.missing(type));
		return found;
	}
}

class CapnProtoSchema extends Schema {
	protected readonly message = "struct";
	protected readonly simple = capnProtoTypes;

	protected enumValue(name: ByteString, index: number): string {
		return `${name} @${index};`;
	}

	protected missing(type: DataType): string {
		return `CapnProto type name is not found for type ${type.name}`;
	}

	#fields(fields: readonly (readonly [name: string, type: string])[]): void {
		fields.forEach(([name, type], i) => {
			this.out.line(`${lower(name)} @${i} : ${type};`);
		});
	}

	protected writeFields(fields: readonly Field[]): void {
		fields.forEach(({ name, type }, i) => {
			const typeName = this.typeName(type, name);
			this.out.line(`${lower(name)} @${i} : ${typeName};`);
		});
	}

	protected typeName(type: DataType, name: ByteString): string {
		if (isArray(type)) return `List(${this.typeName(type.nested, name)})`;
		if (isNullable(type)) {
			this.out.block(`struct ${capital(name)}`, () => {
				const value = this.typeName(type.nested, name);
				this.out.block("union", () =>
					this.#fields([
						["value", value],
						["null", "Void"],
					]),
				);
			});
			return capital(name);
		}
		if (!isMap(type)) return this.commonName(type, name);
		this.out.block(`struct ${capital(name)}`, () => {
			this.out.block("struct Entry", () => {
				const key = this.typeName(type.key, "key");
				const value = this.typeName(type.value, "value");
				this.#fields([
					["key", key],
					["value", value],
				]);
			});
			this.#fields([["entries", "List(Entry)"]]);
		});
		return capital(name);
	}
}

class ProtobufSchema extends Schema {
	protected readonly message = "message";
	protected readonly simple = protobufTypes;

	protected enumValue(name: ByteString, index: number): string {
		return `${name} = ${index};`;
	}

	protected missing(type: DataType): string {
		return `Type ${type.name} is not supported for conversion into Protobuf schema`;
	}

	protected writeFields(fields: readonly Field[]): void {
		fields.forEach(({ name, type }, i) => {
			const typeName = this.typeName(type, name);
			this.out.line(`${typeName} ${lower(name)} = ${i + 1};`);
		});
	}

	/** Lists of lists, and maps of lists, need a message for the inner ones. */
	#wrapped(type: DataType, title: string, name: ByteString): string {
		this.out.block(`message ${title}`, () => this.out.line(`${this.typeName(type, name)} ${name} = 1;`));
		return title;
	}

	protected typeName(type: DataType, name: ByteString): string {
		if (isNullable(type)) return this.typeName(type.nested, name);
		if (isArray(type)) {
			const { nested } = type;
			return `repeated ${isArray(nested) || isMap(nested) ? this.#wrapped(nested, capital(name), name) : this.typeName(nested, name)}`;
		}
		if (!isMap(type)) return this.commonName(type, name);
		const key = type.key.id === "bool" ? "uint32" : protobufTypes[type.key.id];
		if (!key) throw new DbError("BAD_ARGUMENTS", `Type ${type.name} is not supported for conversion into Map key in Protobuf schema`);
		const { value } = type;
		const inner = `${name}Value`;
		const valueName = isArray(value) || isMap(value) ? this.#wrapped(value, capital(inner), inner) : this.typeName(value, inner);
		return `map<${key === "bytes" ? "string" : key}, ${valueName}>`;
	}
}

const named = (names: Readonly<Record<string, string>>): Record<string, string> =>
	Object.fromEntries(Object.entries(names).flatMap(([name, ids]) => ids.split(" ").map((id) => [id, name])));

const capnProtoTypes = named({
	Bool: "bool",
	Int8: "int8",
	UInt8: "uint8",
	Int16: "int16",
	UInt16: "uint16 date",
	Int32: "int32 decimal32 date32",
	UInt32: "uint32 datetime ipv4",
	Int64: "int64 decimal64 datetime64",
	UInt64: "uint64",
	Float32: "float32",
	Float64: "float64",
	Data: "int128 uint128 int256 uint256 decimal128 decimal256 string fixed_string uuid ipv6",
});

const protobufTypes = named({
	bool: "bool",
	int32: "int8 int16 int32 date32",
	uint32: "uint8 uint16 uint32 date datetime ipv4",
	int64: "int64",
	uint64: "uint64 datetime64",
	float: "float32",
	double: "float64",
	bytes: "int128 uint128 int256 uint256 decimal32 decimal64 decimal128 decimal256 string fixed_string uuid ipv6",
});

/** Such a schema starts with a random number whose first bit is 1. */
function capnProtoId(): string {
	const [high, low] = globalThis.crypto.getRandomValues(new Uint32Array(2));
	return `@0x${(((high! | 0x80000000) >>> 0).toString(16) + low!.toString(16).padStart(8, "0")).toLowerCase()};\n\n`;
}

function schemaFunction(name: string, write: (message: ByteString, fields: readonly Field[]) => string): FunctionDefinition {
	return {
		name,
		anyCase: false,
		ownNulls: true,
		constantArguments: [0, 1],
		category: "Other",
		returnType(args) {
			if (args.length < 1 || args.length > 2) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Number of arguments for function ${name} doesn't match: passed ${args.length}, expected 1 or 2`,
				);
			}
			const wrong = args.findIndex(({ type }) => type.id !== "string");
			if (wrong < 0) return types.string;
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				`Illegal type ${args[wrong]!.type.name} of the ${wrong === 0 ? "first" : "second"} argument of function ${name}, expected constant string`,
			);
		},
		execute([structure, message], _resultType, rows, { settings }) {
			const fields = readColumns(constantValue(structure) as ByteString, settings.bool("data_type_default_nullable"));
			const text = write((constantValue(message) as ByteString | undefined) ?? "Message", fields);
			return new ColumnConst(ColumnString.of([text]), rows);
		},
	};
}

const pascal = (name: string): string => name.replace(/(?:^|_)([a-z])/g, (_, letter: string) => letter.toUpperCase());

/** The name of a stream, such as `{ArrayElements, TupleElement(a), Regular}`. */
const streamName = (path: SubstreamPath): string =>
	`{${path
		.map(({ kind, name }) => (kind === "tuple_element" || kind === "variant_element" ? `${pascal(kind)}(${name})` : pascal(kind)))
		.join(", ")}}`;

/** The names of the streams of a type. Variants have streams for the nulls of each type, which exist by name only. */
function streamsOf(type: DataType): string[] {
	const result: string[] = [];
	/** Variants whose streams are being listed, with the path to them and the names of their types. */
	const open: { depth: number; start: string; names: Set<string> }[] = [];
	const close = (): void => {
		const { start, names } = open.pop()!;
		for (const name of names) result.push(`{${start}VariantElements, VariantElementNullMap(${name}.null)}`);
	};
	getSerialization(type).streams([], (path) => {
		const names = path.map((_, i) => streamName(path.slice(i, i + 1)).slice(1, -1));
		const startOf = (depth: number): string =>
			names
				.slice(0, depth)
				.map((name) => `${name}, `)
				.join("");
		while (
			open.length > 0 &&
			(startOf(open.at(-1)!.depth) !== open.at(-1)!.start || path[open.at(-1)!.depth]?.kind !== "variant_elements")
		) {
			close();
		}
		result.push(streamName(path));
		if (path.at(-1)!.kind === "variant_discriminators") {
			open.push({ depth: path.length - 1, start: startOf(path.length - 1), names: new Set() });
		}
		for (const { depth, names: found } of open) if (path[depth + 1]) found.add(path[depth + 1]!.name ?? "");
	});
	while (open.length > 0) close();
	return result;
}

/** The type that a constant text names, or else the type of the argument. */
function typeOf({ type, column }: Argument): DataType {
	const name = constantValue({ type, column, name: "" });
	if (type.id !== "string" || typeof name !== "string") return type;
	try {
		return parseType(name);
	} catch (error) {
		if (error instanceof DbError) return type;
		throw error;
	}
}

register(
	schemaFunction("structure_to_capn_proto_schema", (message, fields) => capnProtoId() + new CapnProtoSchema().write(message, fields)),
	schemaFunction(
		"structure_to_protobuf_schema",
		(message, fields) => `syntax = "proto3";\n\n${new ProtobufSchema().write(message, fields)}`,
	),
	{
		name: "get_type_serialization_streams",
		arity: 1,
		returnType: () => new ArrayType(types.string),
		execute([arg], _resultType, rows) {
			const output = new ArrayBuilder(new StringBuilder());
			output.append(streamsOf(typeOf(arg!)));
			return new ColumnConst(output.finish(), rows);
		},
	},
);
