import { bytesToString, encodeUtf8 } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";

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
		const text = `${Math.floor(time / 1000)}${time % 1000 === 0 ? "" : (((time % 1000) + 1000) % 1000).toString().padStart(3, "0").replace(/^/, ".")}`;
		return quoted ? `'${text}'` : text;
	}
	if (value instanceof Uint8Array)
		return quoted ? `'${escapeText(bytesToString(value)).replaceAll("'", "\\'")}'` : escapeText(bytesToString(value));
	if (value instanceof Map) return `{${Array.from(value, ([key, item]) => `${textOf(key, true)}:${textOf(item, true)}`).join(",")}}`;
	if (Array.isArray(value) || ArrayBuffer.isView(value))
		return `[${Array.from(value as unknown[], (item) => textOf(item, true)).join(",")}]`;
	throw new DbError("BAD_QUERY_PARAMETER", `A parameter cannot be made of the ${typeof value} ${value?.constructor?.name ?? ""}`.trim());
}

/** The texts from which the engine reads the values of parameters. */
export const parameterTexts = (parameters: Parameters = {}): Map<string, string> =>
	new Map(
		Object.entries(parameters).map(([name, value]) => {
			try {
				return [encodeUtf8(name), textOf(value, false)];
			} catch (error) {
				throw error instanceof DbError ? error.addMessage(encodeUtf8(`parameter ${name}`)) : error;
			}
		}),
	);
