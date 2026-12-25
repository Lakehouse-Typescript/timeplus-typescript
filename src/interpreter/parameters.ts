import { stringToBytes } from "../common/bstr.ts";
import { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { Settings } from "../common/settings.ts";
import type { CreateQuery } from "../parser/ast.ts";
import { formatSettingsFrom, getSerialization } from "../serialization/index.ts";
import { parseType } from "../types/index.ts";
import { valueToLiteral } from "./literal.ts";
import { type ParseValue, queryParameters } from "./rewrite/index.ts";

const parameterSettings = formatSettingsFrom(new Settings());

/** Reads the value of `{name:type}`. */
export const parseParameter: ParseValue = (text, typeName) => {
	const type = parseType(typeName);
	const builder = type.builder(1);
	const reader = new ByteReader(stringToBytes(text));
	getSerialization(type).readText("escaped", reader, builder, parameterSettings);
	const value = valueToLiteral(builder.finish().get(0), type);
	if (!value) throw new DbError("BAD_QUERY_PARAMETER", `A query parameter cannot have the type ${typeName}`);
	return { value, length: reader.position };
};

/** A view that is called like a function, with values for `{name:type}`. */
export const isParameterizedView = (query: CreateQuery): boolean =>
	query.object === "view" && query.select !== undefined && queryParameters(query.select).size > 0;
