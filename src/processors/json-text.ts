import { decodeUtf8, encodeUtf8 } from "../common/bstr.ts";

/** An arrow with spaces around it, as a byte string. */
export const ARROW = encodeUtf8(" → ");

export type JsonValue = string | number | boolean | JsonMap | JsonValue[];

/** An object of JSON whose keys come in the order in which they were added. A key can be there twice, as Proton has it. */
export class JsonMap {
	readonly entries: [key: string, value: JsonValue][] = [];

	add(key: string, value: JsonValue): this {
		this.entries.push([key, value]);
		return this;
	}
}

/** The text of `EXPLAIN json = 1`: two spaces for each level, and arrays of plain values on one line. */
export function jsonText(value: JsonValue, offset = 0): string {
	const inner = " ".repeat(offset + 2);
	const outer = " ".repeat(offset);
	if (value instanceof JsonMap) {
		const items = value.entries.map(([key, item]) => `\n${inner}${quote(key)}: ${jsonText(item, offset + 2)}`);
		return `{${items.join(",")}\n${outer}}`;
	}
	if (Array.isArray(value)) {
		if (!value.some((item) => typeof item === "object")) return `[${value.map((item) => jsonText(item)).join(", ")}]`;
		return `[${value.map((item) => `\n${inner}${jsonText(item, offset + 2)}`).join(",")}\n${outer}]`;
	}
	return typeof value === "string" ? quote(value) : String(value);
}

/** JSON of a byte string, as Proton writes it: slashes are escaped, and letters beyond ASCII are not. */
function quote(text: string): string {
	return encodeUtf8(JSON.stringify(decodeUtf8(text)).replaceAll("/", "\\/"));
}
