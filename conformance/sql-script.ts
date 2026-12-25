import { type Block, Block as BlockClass, type Header } from "../src/common/block.ts";
import { stringToBytes } from "../src/common/bstr.ts";
import { ErrorCodes } from "../src/common/error-codes.ts";
import { DbError, toDbError } from "../src/common/errors.ts";
import type { FormatServices } from "../src/common/format-services.ts";
import { createOutput, formatSettingsFrom } from "../src/formats/index.ts";
import { requireFormatOfFile } from "../src/formats/registry.ts";
import { findValuesEnd } from "../src/formats/values-input.ts";
import { QueryContext, type Session } from "../src/interpreter/context.ts";
import { executeStatement, type QueryResult } from "../src/interpreter/execute.ts";
import type { InsertQuery } from "../src/parser/ast.ts";
import type { Statement } from "../src/parser/index.ts";
import { parseNextStatement } from "../src/parser/parse.ts";
import type { Chunk } from "../src/processors/chunk.ts";

/** Runs a script of statements as `proton client --multiquery --testmode` does, with the hints about errors that tests have in comments. */

/** What the comments of a statement say: `-- { serverError 43 }`, `-- { echoOn }`. */
interface Hints {
	serverError: number;
	clientError: number;
	echo: boolean | undefined;
}

const token =
	/\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|#[ !][^\n]*(?:\n|$)|'(?:[^'\\]|\\[\s\S]|'')*'|"(?:[^"\\]|\\[\s\S]|"")*"|`(?:[^`\\]|\\[\s\S]|``)*`|[\s\S]/y;

const isComment = (text: string): boolean => text.startsWith("--") || text.startsWith("/*") || /^#[ !]/.test(text);

function codeOf(text: string): number {
	const word = text.replace(/;$/, "");
	return /^\d+$/.test(word) ? Number(word) : ((ErrorCodes as Readonly<Record<string, number>>)[word] ?? -1);
}

function readHints(text: string): Hints {
	const hints: Hints = { serverError: 0, clientError: 0, echo: undefined };
	let isLeading = true;
	token.lastIndex = 0;
	for (let found = token.exec(text); found; found = token.exec(text)) {
		const [part] = found;
		if (/^\s/.test(part)) continue;
		if (!isComment(part)) {
			isLeading = false;
			continue;
		}
		const words = /\{([^}]*)\}/.exec(part)?.[1]?.trim().split(/\s+/) ?? [];
		for (const [i, word] of words.entries()) {
			if (word === "serverError" && !isLeading) hints.serverError = codeOf(words[i + 1] ?? "");
			else if (word === "clientError" && !isLeading) hints.clientError = codeOf(words[i + 1] ?? "");
			else if (word === "echo" || word === "echoOn") hints.echo = true;
			else if (word === "echoOff") hints.echo = false;
		}
	}
	return hints;
}

/** Goes over spaces and comments. */
function skipBlank(text: string, start: number): number {
	let at = start;
	token.lastIndex = at;
	for (let found = token.exec(text); found && (/^\s/.test(found[0]) || isComment(found[0])); found = token.exec(text)) at = token.lastIndex;
	return at;
}

/** Takes semicolons and a comment on the same line along, since hints stand there. */
function adjustEnd(text: string, start: number): number {
	let end = start;
	let next = skipBlank(text, end);
	while (text[next] === ";") {
		end = next + 1;
		next = skipBlank(text, end);
	}
	let newline = text.indexOf("\n", end);
	if (newline < 0) newline = text.length;
	if (newline <= next) return newline;
	// Another statement begins on this line; a comment before it belongs to that.
	const between = text.slice(end, next);
	return between.trimStart().startsWith("--") || !between.includes("/*") ? next : end;
}

/** Length of the lines with tags at the start of a test. */
function tagsLength(text: string): number {
	if (!/^[ \t]*--[ \t]*Tags:/.test(text)) return 0;
	return /^(?:[ \t]*--[^\n]*\n)+/.exec(text)?.[0].length ?? 0;
}

const blockOf = (header: Header, { columns, rows }: Chunk): Block =>
	new BlockClass(
		header.map(({ name, type }, i) => ({ name, type, column: columns[i]! })),
		rows,
	);

async function writeRows({ rows, header, format }: QueryResult, context: QueryContext, { write, services }: ScriptOptions): Promise<void> {
	if (!rows || header.length === 0) return;
	// It is the client that writes the format, and it may read all files.
	const settings = context.settings.clone();
	if (services) settings.services = services;
	const output = createOutput(format ?? "TabSeparated", header, formatSettingsFrom(settings));
	try {
		for await (const chunk of rows) {
			output.write(blockOf(header, chunk));
			write(output.take());
		}
		const [totals, extremes] = [rows.totals(), rows.extremes()];
		if (totals) output.totals(blockOf(header, totals));
		if (extremes) output.extremes(blockOf(header, extremes));
		if (rows.rowsBeforeLimit !== undefined) output.setRowsBeforeLimit(rows.rowsBeforeLimit);
	} finally {
		// The client has the header already when an error comes, and ends the document.
		output.finish();
		write(output.take());
	}
}

export interface ScriptFailure {
	readonly query: string;
	readonly message: string;
	readonly code: number;
}

export interface ScriptOptions {
	readonly write: (bytes: Uint8Array) => void;
	/** What the client has for the formats that it writes; that of the engine if left out. */
	readonly services?: FormatServices;
	/** Hears of the context of each statement before it runs. */
	readonly onStart?: (context: QueryContext) => void;
}

/** A client sends the next statement only when it has the answer, and views use that time to read the rows of an insert. */
const roundTrip = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

/** Runs a script, a byte string. Ends with the first error that no hint asks for, and gives it back. */
export async function runScript(text: string, session: Session, options: ScriptOptions): Promise<ScriptFailure | undefined> {
	const { write, onStart } = options;
	let echo = false;
	for (let begin = tagsLength(text); ; ) {
		while (/\s/.test(text[begin] ?? "")) begin++;
		if (skipBlank(text, begin) >= text.length) return undefined;
		let statement: Statement;
		let end: number;
		try {
			({ statement, end } = parseNextStatement(text, begin, { clickhouseCompatible: session.settings.bool("is_clickhouse_compatible") }));
		} catch (error) {
			const { code, message } = toDbError(error);
			const failedAt = skipBlank(text, begin);
			let newline = text.indexOf("\n", failedAt);
			if (newline < 0) newline = text.length;
			// The parser stops somewhere in a statement of many lines; the hint is at the end of it.
			const semicolon = text.indexOf(";", failedAt);
			if (semicolon > newline && !readHints(text.slice(begin, newline)).clientError) {
				const lineEnd = text.indexOf("\n", semicolon);
				if (readHints(text.slice(begin, lineEnd < 0 ? text.length : lineEnd)).clientError) newline = lineEnd < 0 ? text.length : lineEnd;
			}
			if (readHints(text.slice(begin, newline)).clientError !== code) return { query: text.slice(begin, newline), message, code };
			begin = newline;
			continue;
		}
		let data: Uint8Array | undefined;
		let next = adjustEnd(text, end);
		if (statement.kind === "insert" && statement.dataStart !== undefined) {
			const { dataStart, format } = statement;
			let newline = text.indexOf("\n", dataStart);
			if (newline < 0) newline = text.length;
			data = stringToBytes(text.slice(dataStart, newline));
			let dataEnd = newline;
			if (format === "Values") {
				dataEnd = dataStart + findValuesEnd(data, data.length);
				while (/\s/.test(text[dataEnd] ?? "") && dataEnd < newline) dataEnd++;
				data = data.subarray(0, dataEnd - dataStart);
				if (text[dataEnd] === ";") dataEnd++;
			}
			next = adjustEnd(text, dataEnd);
			delete statement.dataStart;
		}
		const query = text.slice(begin, next);
		const hints = readHints(query);
		echo = hints.echo ?? echo;
		if (echo) write(stringToBytes(`${query}\n`));
		let failure: DbError | undefined;
		const context = new QueryContext(session);
		context.text = query;
		onStart?.(context);
		try {
			const result = await executeStatement(statement, context);
			if (result.insert) {
				const { infile, format } = statement as InsertQuery;
				const isNamed = infile === undefined || format;
				await result.insert.read(isNamed ? result.insert.format : requireFormatOfFile(infile), data ? [data] : []);
				await result.insert.finish();
				await roundTrip();
			} else await writeRows(result, context, options);
		} catch (error) {
			failure = error instanceof DbError ? error : toDbError(error);
		}
		const expected = hints.serverError || hints.clientError;
		if ((failure?.code ?? 0) !== expected) {
			const message = failure
				? expected
					? `Expected error ${expected} but got: ${failure.display()}`
					: failure.display()
				: `Expected error ${expected}`;
			return { query, message, code: failure?.code ?? 0 };
		}
		begin = next;
	}
}
