import { stringToBytes } from "../../common/bstr.ts";
import { ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { backQuote, formatNode, parseStatement, quoteString } from "../../parser/index.ts";
import { writeEscaped } from "../../serialization/write-text.ts";
import type { ColumnDescription } from "../../storage/columns.ts";
import { parseType } from "../../types/index.ts";

/** The columns of a table as a server tells them to the client that fills it. */

const START = "columns format version: 1\n";

export function writeTableColumns(columns: Iterable<ColumnDescription>): string {
	const list = [...columns];
	const output = new ByteWriter();
	output.text(`${START}${list.length} columns:\n`);
	const part = (text: string): void => writeEscaped(output, stringToBytes(text));
	const tab = (): void => output.text("\t");
	for (const { name, type, defaultKind, defaultExpression, comment, codec, ttl } of list) {
		output.text(`${backQuote(name)} `);
		part(type.name);
		if (defaultKind === "auto_increment") output.text("\tAUTO_INCREMENT");
		else if (defaultExpression) {
			output.text(`\t${defaultKind!.toUpperCase()}\t`);
			part(formatNode(defaultExpression));
		}
		if (comment) {
			output.text("\tCOMMENT ");
			part(quoteString(comment));
		}
		if (codec) {
			tab();
			part(formatNode(codec));
		}
		if (ttl) {
			output.text("\tTTL ");
			part(formatNode(ttl));
		}
		output.text("\n");
	}
	return output.toString();
}

const escapes: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", "0": "\0" };
const unescape = (text: string): string => text.replace(/\\(.)/gs, (_, character: string) => escapes[character] ?? character);

/** Columns from what {@link writeTableColumns} gives. */
export function readTableColumns(text: string): ColumnDescription[] {
	const [first, second, ...lines] = text.split("\n");
	if (`${first}\n` !== START || !second?.endsWith(" columns:")) {
		throw new DbError(
			"CANNOT_PARSE_INPUT_ASSERTION_FAILED",
			`Cannot parse input: expected 'columns format version: 1\\n' before: '${text}'`,
		);
	}
	return lines.slice(0, Number.parseInt(second, 10)).map((line) => {
		const name = /^`(?:[^`\\]|\\.)*`/.exec(line)?.[0] ?? "";
		const [typeName = "", ...modifiers] = line
			.slice(name.length + 1)
			.split("\t")
			.map(unescape);
		const statement = parseStatement(`CREATE STREAM t (${name} int8 ${modifiers.join(" ")})`);
		const [column] = statement.kind === "create" ? (statement.columns?.columns ?? []) : [];
		if (!column) throw new DbError("CANNOT_PARSE_TEXT", "Cannot parse column description");
		return {
			name: column.name,
			type: parseType(typeName),
			defaultKind: column.default?.type,
			defaultExpression: column.default?.expression,
			comment: column.comment ?? "",
			codec: column.codec,
			ttl: column.ttl,
		};
	});
}
