/** Schemas of other formats for the columns of a table, and the streams of a type. */

import { ArrayBuilder, ColumnConst, ColumnString, StringBuilder } from "../../columns/index.ts";
import type { ByteString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { capnProtoSchemaOf, protobufSchemaOf } from "../../formats/schemas-of-columns.ts";
import { parseColumns } from "../../parser/index.ts";
import { getSerialization } from "../../serialization/index.ts";
import type { SubstreamPath } from "../../serialization/serialization.ts";
import { ArrayType, type DataType, isArray, isNullable, isTuple, makeNullable, makeType, parseType, types } from "../../types/index.ts";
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
	schemaFunction("structure_to_capn_proto_schema", capnProtoSchemaOf),
	schemaFunction("structure_to_protobuf_schema", protobufSchemaOf),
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
