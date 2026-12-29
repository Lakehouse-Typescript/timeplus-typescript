import { bytesToString, encodeUtf8 } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { valueToLiteral } from "../interpreter/literal.ts";
import type { ParameterValue } from "../interpreter/rewrite/parameters.ts";
import type { LiteralValue } from "../parser/ast.ts";
import {
	type DataType,
	isArray,
	isDateOrDateTime,
	isMap,
	isTuple,
	parseType,
	removeLowCardinality,
	removeNullable,
} from "../types/index.ts";
import { appenderOf } from "./to-columns.ts";

/** Values for `{name:type}` in a statement, by name. */
export type Parameters = Readonly<Record<string, unknown>>;

const escapes: Readonly<Record<string, string>> = {
	"\\": "\\\\",
	"\t": "\\t",
	"\n": "\\n",
	"\r": "\\r",
	"\0": "\\0",
	"\b": "\\b",
	"\f": "\\f",
};
const escapeText = (text: string): string => text.replace(/[\\\t\n\r\0\b\f]/g, (char) => escapes[char]!);

/** Text of a value: on its own, or `quoted` within an array, a tuple or a map. */
function textOf(value: unknown, quoted: boolean): string {
	switch (typeof value) {
		case "string":
			return quoted ? `'${escapeText(encodeUtf8(value)).replaceAll("'", "\\'")}'` : escapeText(encodeUtf8(value));
		case "number":
			return Number.isNaN(value)
				? "nan"
				: value === Number.POSITIVE_INFINITY
					? "inf"
					: value === Number.NEGATIVE_INFINITY
						? "-inf"
						: String(value);
		case "bigint":
		case "boolean":
			return String(value);
		case "undefined":
			return quoted ? "NULL" : "\\N";
	}
	if (value === null) return quoted ? "NULL" : "\\N";
	if (value instanceof Date) {
		const time = value.getTime();
		if (Number.isNaN(time)) throw new DbError("BAD_QUERY_PARAMETER", "The time is not valid");
		// As a number, so that it does not depend on a time zone.
		const text = (time / 1000).toFixed(time % 1000 ? 3 : 0);
		return quoted ? `'${text}'` : text;
	}
	if (value instanceof Uint8Array)
		return quoted ? `'${escapeText(bytesToString(value)).replaceAll("'", "\\'")}'` : escapeText(bytesToString(value));
	if (value instanceof Map) return `{${Array.from(value, ([key, item]) => `${textOf(key, true)}:${textOf(item, true)}`).join(",")}}`;
	if (Array.isArray(value) || ArrayBuffer.isView(value))
		return `[${Array.from(value as unknown[], (item) => textOf(item, true)).join(",")}]`;
	throw new DbError("BAD_QUERY_PARAMETER", `A parameter cannot be made of the ${typeof value} ${value?.constructor?.name ?? ""}`.trim());
}

const isoTime = (value: unknown): value is string =>
	typeof value === "string" && /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?$/.test(value);

/** Dates need their unit and tuples need their field names, even inside collections. */
function needsType(value: unknown, type: DataType): boolean {
	if (value instanceof Date || isoTime(value)) return isDateOrDateTime(removeNullable(removeLowCardinality(type)));
	if (value === null || typeof value !== "object") return false;
	if (isArray(type) && Array.isArray(value)) return value.some((item) => needsType(item, type.nested));
	if (isMap(type)) {
		if (!(value instanceof Map)) return true;
		for (const [key, item] of value) if (needsType(key, type.key) || needsType(item, type.value)) return true;
	}
	return isTuple(type);
}

function bind(value: object | string, typeName: string): LiteralValue | string {
	if (typeName === "Identifier") return textOf(value, false);
	const type = parseType(typeName);
	if (!needsType(value, type)) return textOf(value, false);
	const builder = type.builder(1);
	appenderOf(type)(builder, value);
	const literal = valueToLiteral(builder.finish().get(0), type);
	if (!literal) throw new DbError("BAD_QUERY_PARAMETER", `A query parameter cannot have the type ${typeName}`);
	return literal;
}

function parameterValue(name: string, value: unknown): ParameterValue {
	const named = (error: unknown): never => {
		throw error instanceof DbError ? error.addMessage(encodeUtf8(`parameter ${name}`)) : error;
	};
	try {
		if (!isoTime(value) && (value === null || typeof value !== "object" || ArrayBuffer.isView(value))) return textOf(value, false);
		if (value instanceof Date && Number.isNaN(value.getTime())) throw new DbError("BAD_QUERY_PARAMETER", "The time is not valid");
	} catch (error) {
		return named(error);
	}
	// The query log and the statement both ask for this value. A name can occur with different types.
	const bound = new Map<string, LiteralValue | string>();
	return (type) => {
		try {
			const result = bound.get(type) ?? bind(value, type);
			bound.set(type, result);
			return result;
		} catch (error) {
			return named(error);
		}
	};
}

/** Values of a statement, keyed by their names in SQL. */
export const parameterValues = (parameters: Parameters = {}): Map<string, ParameterValue> =>
	new Map(Object.entries(parameters).map(([name, value]) => [encodeUtf8(name), parameterValue(name, value)]));
