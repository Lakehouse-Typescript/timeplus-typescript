/** Reading and writing JSON for the REST interface. */

/** Strings are ordinary ones here, not byte strings. A `Map` is an object that keeps the order of its names. */
export type Json =
	string | number | bigint | boolean | null | undefined | readonly Json[] | ReadonlyMap<string, Json> | { readonly [name: string]: Json };

export type JsonObject = Readonly<Record<string, Json>>;

function writeText(text: string): string {
	return JSON.stringify(text)
		.replaceAll("/", "\\/")
		.replace(/\\u([0-9a-f]{4})/g, (_, digits: string) => `\\u${digits.toUpperCase()}`);
}

function writeObject(entries: readonly (readonly [string, Json])[]): string {
	return `{${entries.map(([name, value]) => `${writeText(name)}:${writeJson(value)}`).join(",")}}`;
}

/** The text of a value. Objects have their names in the order of the alphabet, and none that are undefined. */
export function writeJson(value: Json): string {
	if (typeof value === "string") return writeText(value);
	if (typeof value !== "object" || value === null) return String(value ?? null);
	if (Array.isArray(value)) return `[${value.map(writeJson).join(",")}]`;
	if (value instanceof Map) return writeObject([...value]);
	const entries = Object.entries(value).filter(([, inner]) => inner !== undefined);
	return writeObject(entries.sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The text of a value inside of an object that a client has sent. */
export const textOf = (value: Json): string => (typeof value === "string" ? value : value === undefined ? "" : writeJson(value));

export type FieldType = "string" | "int" | "bool" | "array" | "object";

/** Names of the fields of an object with their types. */
export interface Schema {
	readonly required?: Readonly<Record<string, FieldType>>;
	readonly optional?: Readonly<Record<string, FieldType>>;
}

const typeChecks: Readonly<Record<FieldType, (value: Json) => boolean>> = {
	string: (value) => typeof value === "string",
	int: (value) => Number.isInteger(value),
	bool: (value) => typeof value === "boolean",
	array: Array.isArray,
	object: (value) => typeof value === "object",
};

/** Says what is wrong with an object, or gives `undefined`. */
export function checkSchema({ required = {}, optional = {} }: Schema, object: JsonObject): string | undefined {
	for (const name of Object.keys(required).sort()) {
		if (!Object.hasOwn(object, name)) return `Required param '${name}' is missing.`;
		if (!typeChecks[required[name]!](object[name])) return `Invalid type of param '${name}'`;
	}
	for (const name of Object.keys(optional).sort()) {
		if (Object.hasOwn(object, name) && !typeChecks[optional[name]!](object[name])) return `Invalid type of param '${name}'`;
	}
	return undefined;
}
