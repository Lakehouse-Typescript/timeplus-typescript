import type { Value } from "../columns/index.ts";
import { stringToBytes } from "../common/bstr.ts";
import { ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { Settings } from "../common/settings.ts";
import { valueToLiteral } from "../interpreter/literal.ts";
import type { LiteralValue } from "../parser/ast.ts";
import { formatFloat, formatLiteral } from "../parser/quoting.ts";
import { formatSettingsFrom, getSerialization } from "../serialization/index.ts";
import { JsonDocument, JsonKind } from "../serialization/json-document.ts";
import type { DataType } from "../types/index.ts";

/** What a task remembers from one run to the next. Its query uses the values as `${name}`. */
export type Checkpoint = ReadonlyMap<string, string>;

const shortEscapes: Readonly<Record<string, string>> = {
	"\b": "\\b",
	"\t": "\\t",
	"\n": "\\n",
	"\f": "\\f",
	"\r": "\\r",
	'"': '\\"',
	"\\": "\\\\",
	"/": "\\/",
};

function quote(text: string): string {
	const escape = (char: string): string => shortEscapes[char] ?? `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the ones that JSON does not allow
	return `"${text.replace(/[\0-\x1f"\\/]/g, escape)}"`;
}

/** Numbers from 1e-15 up to 1e15 have no exponent. */
function doubleText(value: number): string {
	const size = Math.abs(value);
	if (size === 0) return "0";
	if (size < 1e-15 || size >= 1e15) return value.toExponential();
	const [digits = "", exponent] = String(value).split("e-");
	if (exponent === undefined) return digits;
	return `${value < 0 ? "-" : ""}0.${"0".repeat(Number(exponent) - 1)}${digits.replace(/[-.]/g, "")}`;
}

/** Text of a value; lists and objects take several lines. */
function textOf(document: JsonDocument, at: number, indent: string): string {
	const kind = document.kind(at);
	switch (kind) {
		case JsonKind.null:
			return "null";
		case JsonKind.true:
			return "true";
		case JsonKind.false:
			return "false";
		case JsonKind.int:
		case JsonKind.uint:
			return String(document.integer(at));
		case JsonKind.double:
			return doubleText(document.number(at));
		case JsonKind.string:
			return quote(document.string(at));
	}
	const inner = `${indent}  `;
	if (kind === JsonKind.array) {
		const items = document.elements(at).map((item) => `${inner}${textOf(document, item, inner)}`);
		return `[\n${items.join(",\n")}\n${indent}]`;
	}
	const members = [...new Map(document.members(at))].sort(([a], [b]) => (a < b ? -1 : 1));
	const lines = members.map(([name, item]) => `${inner}${quote(name)} : ${textOf(document, item, inner)}`);
	return `{\n${lines.map((line, i) => `${line}${i < lines.length - 1 ? "," : ""}\n`).join("")}${indent}}`;
}

/** Reads a JSON object. Its values become text, which is what the query of a task gets. */
export function parseCheckpoint(text: string): Checkpoint {
	if (text === "") return new Map();
	const document = new JsonDocument();
	if (!document.parse(stringToBytes(text)) || document.kind(0) !== JsonKind.object) {
		throw new DbError("INCORRECT_DATA", "Checkpoint string is not valid JSON.");
	}
	const values = new Map<string, string>();
	for (const [name, at] of document.members(0)) {
		const kind = document.kind(at);
		if (kind === JsonKind.null) throw new DbError("UNKNOWN_EXCEPTION", "Failed in parsing Checkpoint string.");
		values.set(name, kind === JsonKind.string ? document.string(at) : textOf(document, at, ""));
	}
	return values;
}

/** Writes a checkpoint as JSON, with the names in alphabetical order. */
export function checkpointText(checkpoint: Checkpoint): string {
	const pairs = [...checkpoint].sort(([a], [b]) => (a < b ? -1 : 1));
	return `{${pairs.map(([name, value]) => `${quote(name)}:${quote(value)}`).join(",")}}`;
}

/** Puts the values of a checkpoint into the text of a query. */
export function insertCheckpoint(sql: string, checkpoint: Checkpoint): string {
	return sql.replace(/\$\{([^}]*)\}/g, (token, name: string) => checkpoint.get(name) ?? token);
}

/** Booleans count as numbers here. */
function withoutBooleans(literal: LiteralValue): LiteralValue {
	switch (literal.type) {
		case "bool":
			return { type: "uint64", value: literal.value ? 1n : 0n };
		case "array":
		case "tuple":
			return { type: literal.type, value: literal.value.map(withoutBooleans) };
		case "map":
			return { type: "map", value: literal.value.map(([key, value]) => [withoutBooleans(key), withoutBooleans(value)]) };
		default:
			return literal;
	}
}

const textSettings = formatSettingsFrom(new Settings());

function plainText(value: Value, type: DataType): string {
	const output = new ByteWriter();
	getSerialization(type).writeText("plain", type.columnOf([value]), 0, output, textSettings);
	return output.toString();
}

/** Text of a value from a column, as a checkpoint keeps it. */
export function checkpointValue(value: Value, type: DataType): string {
	const literal = valueToLiteral(value, type);
	if (!literal) return plainText(value, type);
	if (literal.type === "string") return literal.value;
	if ("text" in literal) return literal.text;
	// Only numbers within lists have a point if they are whole.
	return literal.type === "float64" ? formatFloat(literal.value).replace(/\.$/, "") : formatLiteral(withoutBooleans(literal));
}
