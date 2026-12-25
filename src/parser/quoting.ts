import type { LiteralValue } from "./ast.ts";

/** Writes names, strings and constants the way they stand in a query. */

const escapes: Readonly<Record<string, string>> = {
	"\b": "\\b",
	"\f": "\\f",
	"\n": "\\n",
	"\r": "\\r",
	"\t": "\\t",
	"\0": "\\0",
	"\\": "\\\\",
	"'": "\\'",
	"`": "\\`",
};

export function quoteString(text: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters to escape
	return `'${text.replace(/[\b\f\n\r\t\0\\']/g, (char) => escapes[char]!)}'`;
}

export function backQuote(name: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters to escape
	return `\`${name.replace(/[\b\f\n\r\t\0\\`]/g, (char) => escapes[char]!)}\``;
}

/** Puts a name in back quotes unless it is a plain word that cannot be taken for something else. */
export function backQuoteIfNeeded(name: string): string {
	return /^[a-zA-Z_]\w*$/.test(name) && !/^(?:null|distinct|all)$/i.test(name) ? name : backQuote(name);
}

/** The shortest text that reads as the same number, with a point so that it does not read as a whole number. */
export function formatFloat(value: number): string {
	if (Number.isNaN(value)) return "nan";
	if (!Number.isFinite(value)) return value > 0 ? "inf" : "-inf";
	const text = Object.is(value, -0) ? "-0" : String(value).replace("e+", "e");
	return /[.e]/.test(text) ? text : `${text}.`;
}

/** Text of a constant. */
export function formatLiteral(value: LiteralValue): string {
	switch (value.type) {
		case "null":
			return "NULL";
		case "bool":
			return value.value ? "true" : "false";
		case "float64":
			return formatFloat(value.value);
		case "string":
			return quoteString(value.value);
		case "array":
			return `[${value.value.map(formatLiteral).join(", ")}]`;
		case "tuple": {
			// With one element the brackets alone would be read as the element.
			const elements = value.value.map(formatLiteral).join(", ");
			return value.value.length > 1 ? `(${elements})` : `tuple(${elements})`;
		}
		case "map":
			return `(${value.value.map(([key, item]) => `(${formatLiteral(key)}, ${formatLiteral(item)})`).join(", ")})`;
		default:
			return String(value.value);
	}
}
