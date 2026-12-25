import type { Header, NameAndType } from "../../common/block.ts";
import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { backQuote } from "../../parser/index.ts";
import { parseType } from "../../types/index.ts";

const start = "columns format version: 1\n";

/** `columns.txt`: names and types of the columns of a part. */
export function writeColumnList(columns: Header): Uint8Array {
	const lines = columns.map(({ name, type }) => `${backQuote(name)} ${type.name}\n`);
	return stringToBytes(`${start}${columns.length} columns:\n${lines.join("")}`);
}

const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", b: "\b", f: "\f", a: "\x07", v: "\v" };
const unquote = (name: string): string => name.slice(1, -1).replace(/\\(.)/gs, (_, character: string) => escapes[character] ?? character);

export function readColumnList(bytes: Uint8Array): Header {
	const text = bytesToString(bytes);
	const count = /^\d+(?= columns:\n)/.exec(text.slice(start.length));
	if (!text.startsWith(start) || !count) {
		throw new DbError(
			"CANNOT_PARSE_INPUT_ASSERTION_FAILED",
			`Cannot parse input: expected 'columns format version: 1\\n' before: '${text}'`,
		);
	}
	const columns: NameAndType[] = [];
	const line = /(`(?:[^`\\]|\\.)*`) ([^\n]*)\n/sy;
	line.lastIndex = text.indexOf("\n", start.length) + 1;
	for (let i = Number(count[0]); i > 0; i--) {
		const match = line.exec(text);
		if (!match) throw new DbError("CANNOT_PARSE_INPUT_ASSERTION_FAILED", `Cannot parse list of columns: '${text}'`);
		columns.push({ name: unquote(match[1]!), type: parseType(match[2]!) });
	}
	return columns;
}
