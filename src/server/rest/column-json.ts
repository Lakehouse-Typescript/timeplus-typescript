import { decodeUtf8 } from "../../common/bstr.ts";
import type { ColumnDeclaration } from "../../parser/ast.ts";
import { formatNode } from "../../parser/index.ts";
import { formatType } from "../../parser/data-type.ts";
import { checkSchema, type Json, type JsonObject, type Schema, textOf } from "./json.ts";

/** Columns of streams as clients send and get them. */

const columnSchema: Schema = {
	required: { name: "string", type: "string" },
	optional: {
		nullable: "bool",
		default: "string",
		alias: "string",
		comment: "string",
		compression_codec: "string",
		ttl_expression: "string",
		skipping_index_expression: "string",
	},
};
const externalColumnSchema: Schema = {
	required: { name: "string", type: "string" },
	optional: { nullable: "bool", default: "string", alias: "string" },
};

const reservedNames: ReadonlySet<string> = new Set(["_tp_time", "_tp_sn", "_tp_index_time"]);

export const columnsIn = (payload: JsonObject): readonly JsonObject[] => (payload.columns ?? []) as readonly JsonObject[];

/** Says what is wrong with the columns of a new stream. */
export function checkColumns(columns: readonly JsonObject[], isExternal = false): string | undefined {
	for (const column of columns) {
		const problem = checkSchema(isExternal ? externalColumnSchema : columnSchema, column);
		if (problem) return problem;
		if (!isExternal && reservedNames.has(textOf(column.name))) return `Column '${textOf(column.name)}' is reserved.`;
	}
	return undefined;
}

/** A column as it stands in `CREATE STREAM`. */
export function columnDefinition(column: JsonObject): string {
	const type = textOf(column.type);
	const parts = [`\`${textOf(column.name)}\``, column.nullable ? `nullable(${type})` : type];
	const add = (key: string, print: (text: string) => string): void => {
		if (column[key] !== undefined) parts.push(print(textOf(column[key])));
	};
	if (column.default !== undefined) {
		const value = textOf(column.default);
		if (value !== "") parts.push(`DEFAULT ${type === "string" ? `'${value}'` : value}`);
	} else add("alias", (text) => `ALIAS ${text}`);
	add("comment", (text) => `COMMENT '${text}'`);
	add("compression_codec", (text) => `CODEC(${text})`);
	add("ttl_expression", (text) => `TTL ${text}`);
	add("skipping_index_expression", (text) => `, ${text}`);
	return parts.join(" ");
}

/** A column of a stream that exists. */
export function describeColumn({ name, type, default: given, comment, codec, ttl }: ColumnDeclaration): Json {
	const typeText = type ? decodeUtf8(formatType(type)) : "";
	const inner = /^nullable\((.*)\)$/s.exec(typeText)?.[1];
	const expression = given?.expression && decodeUtf8(formatNode(given.expression));
	const shown = inner ?? typeText;
	return {
		name: decodeUtf8(name),
		nullable: inner !== undefined,
		type: shown,
		...(given?.type === "default" && { default: shown === "string" ? expression!.slice(1, -1) : expression }),
		...(given?.type === "alias" && { alias: expression }),
		...(comment !== undefined && { comment: decodeUtf8(comment) }),
		...(codec && { codec: decodeUtf8(formatNode(codec)) }),
		...(ttl && { ttl: decodeUtf8(formatNode(ttl)) }),
	};
}
