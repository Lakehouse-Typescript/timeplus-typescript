import { type ByteString, encodeUtf8 } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";

/** Checks for programs in JavaScript, which nobody else tells that something is in the wrong place. */

const refuse = (message: string): never => {
	throw new DbError("BAD_ARGUMENTS", encodeUtf8(message));
};

const nameOf = (value: unknown): string => {
	if (value === null || value === undefined) return String(value);
	if (typeof value === "object") return value.constructor?.name ?? "object";
	return `the ${typeof value} ${typeof value === "string" ? JSON.stringify(value.slice(0, 60)) : String(value)}`;
};

/** Throws if `options` are no object, or have a property that is no option. */
export function checkOptions(call: string, options: unknown, names: readonly string[]): void {
	const known = `The options are ${names.join(", ")}`;
	if (typeof options !== "object" || options === null) refuse(`${call} takes an object with options, not ${nameOf(options)}. ${known}`);
	const unknown = Object.keys(options as object).find((name) => !names.includes(name));
	if (unknown !== undefined) refuse(`${call} has no option ${unknown}. ${known}`);
}

export function sqlOf(value: unknown): ByteString {
	return typeof value === "string" ? encodeUtf8(value) : refuse(`The SQL must be a string, not ${nameOf(value)}`);
}

export function checkRows(rows: unknown): void {
	if (typeof rows === "object" && rows !== null && (Symbol.asyncIterator in rows || Symbol.iterator in rows)) return;
	refuse(`insert() takes an array of rows, or something that for await can read, not ${nameOf(rows)}. A single row goes in as [row]`);
}

/** Also finds options that stand where the parameters belong. */
export function checkParameters(sql: ByteString, parameters: unknown): void {
	if (parameters === undefined) return;
	if (typeof parameters !== "object" || parameters === null || Array.isArray(parameters)) {
		refuse(`Parameters are an object with names, such as { id: 1 } for {id:int32} in the SQL, not ${nameOf(parameters)}`);
	}
	const option = ["settings", "signal", "queryId", "values", "rowMode"].find((name) => name in (parameters as object));
	if (option === undefined || new RegExp(`\\{\\s*${option}\\s*:`).test(sql)) return;
	refuse(`The SQL has no parameter ${option}. Options come after the parameters: (sql, {}, { ${option}: … })`);
}
